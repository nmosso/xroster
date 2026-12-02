import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';
import type { AppConfig } from './config';
import type { RosterStore } from './db/store';
import { PgRosterStore } from './db/pgStore';
import { TenantsRepo, createReadOnlyPool, type Queryable } from './db/tenantsRepo';
import { ApprovalManager } from './core/approvals';
import { EvolutionClient } from './core/evolutionClient';
import { Jarvis } from './core/jarvis';
import { errorMessage, silentLogger, type Logger } from './core/logger';
import { ProviderRouter, type ProviderAdapter } from './providers/providerRouter';
import { GeminiAdapter, type GeminiClientLike } from './providers/geminiAdapter';
import { ClaudeApiAdapter, ClaudeCliAdapter } from './providers/claudeAdapter';
import { spawnRunner, type CommandRunner } from './tools/commandRunner';
import { RedisMonitoringSource, type RedisLike } from './tools/monitoringSource';
import { SshTool } from './tools/ssh';
import { PlanningRepo } from './tools/planningRepo';
import { XManagerClient } from './tools/xmanagerClient';
import { RestartCooldown } from './core/restartCooldown';
import { SupportTicketIntake } from './core/supportTickets';
import { registerXManagerTools } from './org/toolRegistry';
import { ChannelTriage, type RestartProposal } from './agents/channelTriage';
import { Sentinel } from './agents/sentinel';
import { Tank, parseServiceUnits } from './agents/tank';
import { Shikamaru } from './agents/shikamaru';
import { Axelrod } from './agents/axelrod';
import { Atlas, createTicketsReader } from './agents/atlas';
import { Cerverus } from './agents/cerverus';
import { JarvisRoutines } from './agents/jarvisRoutines';
import { ShikamaruRoutines } from './agents/shikamaruRoutines';
import { Skipper } from './agents/skipper';
import { createStaffChat } from './agents/staffChat';
import { TankRoutines } from './agents/tankRoutines';
import { DeployTools } from './tools/deployTools';
import { SemaphoreClient } from './tools/semaphoreClient';
import { createSecurityProbes, type SecurityProbes } from './tools/securityProbes';
import { createServer } from './server';
import { createApiRouter } from './web/apiRouter';
import { createApiV2Router } from './web/apiV2Router';
import { createApiM2mRouter } from './web/apiM2mRouter';
import { WebAuth } from './web/auth';
import { createOrgCore, type OrgCore } from './org/core';
import { loadReleaseCatalog } from './org/releaseCatalog';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Dependencias externas inyectables (tests L2); por defecto se crean desde la configuración. */
export interface AppDeps {
    store?: RosterStore;
    redis?: RedisLike & { quit(): Promise<unknown> };
    tenantsDb?: Queryable & { end(): Promise<void> };
    runner?: CommandRunner;
    fetchImpl?: typeof fetch;
    geminiClient?: GeminiClientLike;
    /** Probes de superficie de Cerverus (TLS, /internal/, permisos, rol de BD). */
    securityProbes?: SecurityProbes;
    /** Intervalo de polling de tareas de Semaphore (tests). */
    skipperPollMs?: number;
    /** Espera previa al post-check de un canal reiniciado (tests); por defecto 20 s. */
    postCheckDelayMs?: number;
    logger?: Logger;
    /** Directorio del SPA compilado; por defecto `dist/web` si contiene index.html; null lo desactiva. */
    webStaticDir?: string | null;
    /** Directorio org/ (org_chart.yaml + ROLE.md + SKILL.md); por defecto el del repo. */
    orgDir?: string;
}

/** `dist/web` tanto desde dist/app.js (build) como desde src/app.ts (tsx). */
const DEFAULT_WEB_DIR = resolve(__dirname, '..', 'dist', 'web');

export interface App {
    readonly jarvis: Jarvis;
    readonly sentinel: Sentinel;
    readonly server: Server;
    /** Núcleo organizacional v2 (REQ-2026-014 Ola 1). */
    readonly orgCore: OrgCore;
    /** initSchema (001 + 002) + staff_profiles + HTTP + polling de Sentinel + scheduler. Devuelve el puerto efectivo. */
    start(): Promise<number>;
    /** Graceful shutdown idempotente. */
    stop(): Promise<void>;
}

const NAME_CACHE_TTL_MS = 10 * 60_000;

export function createApp(cfg: AppConfig, deps: AppDeps = {}): App {
    const logger = deps.logger ?? silentLogger;
    const store = deps.store ?? new PgRosterStore(cfg.pgXrosterUrl);
    // RF-01: org/ se valida antes de crear conexiones o abrir puertos; un OrgLoadError aborta el arranque.
    const orgCore: OrgCore = createOrgCore({
        store, logger, budgetLimits: cfg.budgetLimits, ...(deps.orgDir ? { orgDir: deps.orgDir } : {}),
        onBudgetAlert: (e): Promise<void> => axelrod.onBudgetAlert(e)
    });
    const runner = deps.runner ?? spawnRunner;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const redis = deps.redis ?? toRedisLike(new Redis(cfg.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false }), logger);
    const tenantsDb = deps.tenantsDb ?? createReadOnlyPool(cfg.pgXserverRoUrl);
    const tenants = new TenantsRepo(tenantsDb);

    const adapters: Partial<Record<'gemini' | 'claude', ProviderAdapter>> = {};
    if (cfg.geminiApiKey || deps.geminiClient) {
        adapters.gemini = new GeminiAdapter({
            model: cfg.geminiModelFast,
            ...(cfg.geminiApiKey ? { apiKey: cfg.geminiApiKey } : {}),
            ...(deps.geminiClient ? { client: deps.geminiClient } : {})
        });
    }
    adapters.claude = cfg.claudeProvider === 'api'
        ? new ClaudeApiAdapter({ apiKey: cfg.anthropicApiKey ?? '', model: cfg.claudeModel, fetchImpl })
        : new ClaudeCliAdapter({ runner, model: cfg.claudeModel });
    const router = new ProviderRouter({ store, adapters, logger, budgetGuard: orgCore.budget });

    const messenger = new EvolutionClient({
        baseUrl: cfg.evolutionApiUrl, apiKey: cfg.evolutionApiKey, instance: cfg.evolutionInstance, commandGroupId: cfg.commandGroupId, fetchImpl
    });
    const approvals = new ApprovalManager({ store });
    const monitoring = new RedisMonitoringSource(redis);

    const names = new Map<string, { name: string | null; at: number }>();
    const resolveName = async (position: string): Promise<string | null> => {
        const hit = names.get(position);
        if (hit && Date.now() - hit.at < NAME_CACHE_TTL_MS) return hit.name;
        const t = await tenants.findByPosition(position);
        names.set(position, { name: t?.name ?? null, at: Date.now() });
        return t?.name ?? null;
    };

    const sentinel = new Sentinel({
        store, source: monitoring, logger, resolveName,
        notify: (text) => messenger.sendText(cfg.commandGroupId, text),
        pollMs: cfg.sentinelPollMs, cooldownMs: cfg.sentinelAlertCooldownMs, stormThreshold: cfg.sentinelStormThreshold,
        notifyComponents: cfg.sentinelNotifyComponents, notifyReminders: cfg.sentinelNotifyReminders,
        vmGraceMs: cfg.sentinelVmGraceMs, irdGraceMs: cfg.sentinelIrdGraceMs,
        workOrders: orgCore.workOrders, channels: new ChannelTriage({
            tenants, registry: orgCore.registry, logger, propose: (r): Promise<RestartProposal> => tank.proposeChannelRestart(r)
        })
    });
    // REQ-2026-021: canales vía xManager. Las tools xmanager_* son la única vía hacia el cliente (RBAC + Risk Gate + cooldown).
    const xmanager = new XManagerClient({ apiKey: cfg.xmanager.apiKey, port: cfg.xmanager.port, fetchImpl });
    const tank = new Tank({
        channelOps: {
            registry: orgCore.registry, riskGate: orgCore.riskGate, riskApprovals: orgCore.stores.riskApprovals, client: xmanager,
            cooldown: new RestartCooldown({ store }), postCheckDelayMs: deps.postCheckDelayMs,
            notify: (text) => messenger.sendText(cfg.commandGroupId, text)
        },
        tenants, monitoring, approvals, router, fetchImpl, logger,
        ssh: new SshTool({ runner, user: cfg.sshUser, keyPath: cfg.sshKeyPath, timeoutMs: cfg.sshTimeoutMs }),
        serviceUnits: parseServiceUnits(cfg.tankServiceUnits ?? undefined)
    });
    registerXManagerTools(orgCore.registry, { diagnose: (position, query) => xmanager.diagnose(position, query), restart: (r) => tank.restartChannel(r) });
    const supportTickets = new SupportTicketIntake({ store, logger, attend: (t) => sentinel.attendTicket(t) });
    const repo = new PlanningRepo({
        runner, localDir: cfg.xplanningLocalDir, repoUrl: cfg.xplanningRepoUrl, branch: cfg.xplanningBranch,
        ...(cfg.xplanningGitToken ? { token: cfg.xplanningGitToken } : {})
    });
    const shikamaru = new Shikamaru({ router, approvals, logger, repo });
    const webAuth = new WebAuth(cfg.web);
    const releases = { projectId: cfg.semaphore.projectId, allowedTemplates: cfg.semaphore.allowedTemplates };
    const staffChat = createStaffChat({ core: orgCore, store, releases, dryRun: cfg.skipper.dryRun, authFailures: (ms) => webAuth.authFailures(ms) });
    const jarvis = new Jarvis({
        commandGroupId: cfg.commandGroupId, ownerPhones: cfg.ownerPhones, store, messenger, approvals, router,
        agents: { sentinel, tank, shikamaru, ...staffChat }, sentinelControl: sentinel, riskGate: orgCore.riskGate, logger
    });
    // Ola 2 (REQ-2026-015): rutinas deterministas de Axelrod (08:15) antes que las de Jarvis (08:30).
    const notify = (text: string): Promise<void> => jarvis.notify(text);
    const scheduler = orgCore.scheduler;
    // Ola 3 (REQ-2026-016) + Catálogo de Releases (REQ-2026-020): se valida fail-fast al arranque.
    const releaseCatalog = loadReleaseCatalog(deps.orgDir, cfg.releaseTemplateEnv);
    // Skipper solo despliega el stack xManager: la configuración legada de otros sistemas se ignora (con aviso), no aborta.
    const ignoredLegacy = [...releaseCatalog.ignoredEnv, ...(cfg.ignoredLegacyEnv ?? [])];
    if (ignoredLegacy.length > 0) {
        logger.warn('skipper: configuración legada fuera de alcance ignorada (quitarla del .env)', { ignored: ignoredLegacy.join(', ') });
    }
    const cerverus = new Cerverus({
        core: orgCore, store, notify, logger, catalog: releaseCatalog, authFailures: (ms) => webAuth.authFailures(ms),
        authFailThreshold: cfg.cerverus.authFailThreshold, authP0Threshold: cfg.cerverus.authP0Threshold,
        probes: deps.securityProbes ?? createSecurityProbes({
            tlsHost: cfg.cerverus.tlsHost, tlsMinDays: cfg.cerverus.tlsMinDays, internalCheckUrl: cfg.cerverus.internalCheckUrl,
            envFilePath: cfg.cerverus.envFilePath, db: tenantsDb, fetchImpl
        })
    });
    cerverus.register(scheduler);
    orgCore.riskGate.onHighRisk((a) => cerverus.review(a));
    const atlas = new Atlas({ core: orgCore, store, logger, tickets: createTicketsReader(tenantsDb) });
    atlas.register(scheduler);
    new TankRoutines({ core: orgCore, store, tank, monitoring, atlas, notify, logger }).register(scheduler);
    new ShikamaruRoutines({ core: orgCore, store, repo, shikamaru, atlas, notify, logger }).register(scheduler);
    // Ola 4 (REQ-2026-017) + Pipelines Multi-Etapa (REQ-2026-020): Semaphore UI es el único ejecutor; dry-run salvo SKIPPER_DRY_RUN=false.
    const semaphore = new SemaphoreClient({
        baseUrl: cfg.semaphore.url, token: cfg.semaphore.apiToken, user: cfg.semaphore.user, password: cfg.semaphore.password,
        allowedProjectId: cfg.semaphore.projectId, allowedTemplates: cfg.semaphore.allowedTemplates,
        catalogTemplates: releaseCatalog.templateIds, fetchImpl
    });
    const skipper = new Skipper({
        core: orgCore, store, atlas, notify, logger, semaphore, dryRun: cfg.skipper.dryRun,
        taskTimeoutMs: cfg.skipper.taskTimeoutMs, smokeTimeoutMs: cfg.skipper.smokeTimeoutMs, pollIntervalMs: deps.skipperPollMs,
        tools: new DeployTools({
            semaphore, projectId: cfg.semaphore.projectId, allowedTemplates: cfg.semaphore.allowedTemplates,
            catalog: releaseCatalog, smokeTimeoutMs: cfg.skipper.smokeTimeoutMs, fetchImpl
        })
    });
    skipper.register(scheduler);
    const axelrod = new Axelrod({
        core: orgCore, store, notify, logger, onHeadroom: () => scheduler.runNow('shikamaru', 'headroom-architecture-review')
    });
    axelrod.register(scheduler);
    new JarvisRoutines({ core: orgCore, store, axelrod, notify, logger }).register(scheduler);
    const apiV2 = createApiV2Router({ auth: webAuth, core: orgCore, notify, releases, logger });
    const apiM2m = createApiM2mRouter({
        token: cfg.m2mToken, core: orgCore, catalog: releaseCatalog, skipper, semaphore, dryRun: cfg.skipper.dryRun, notify, logger
    });
    const api = createApiRouter({
        auth: webAuth, store, approvals, sentinel, logger, notify, orgCore,
        probes: {
            redis: async () => { await redis.scan('0', 'MATCH', 'monitoring:tenant:*', 'COUNT', 1); return true; },
            evolution: () => messenger.ping()
        }
    });
    if (!cfg.web.password || !cfg.web.sessionSecret) {
        logger.warn('cpanel-roster deshabilitado: falta ROSTER_WEB_PASSWORD o ROSTER_SESSION_SECRET (/api/* responde 503)');
    }
    const staticDir = deps.webStaticDir !== undefined ? deps.webStaticDir : (existsSync(join(DEFAULT_WEB_DIR, 'index.html')) ? DEFAULT_WEB_DIR : null);
    const server = createServer({
        secret: cfg.webhookSecret, onMessage: (p) => jarvis.handle(p), onSupportTicket: (t) => supportTickets.accept(t), api, apiV2, apiM2m, staticDir, logger
    });

    let stopping: Promise<void> | null = null;

    return {
        jarvis, sentinel, server, orgCore,
        async start() {
            await store.initSchema();
            await orgCore.start();
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(cfg.port, () => { server.off('error', reject); resolve(); });
            });
            sentinel.start();
            const port = (server.address() as AddressInfo).port;
            logger.info('xRoster iniciado', { port, sentinel_poll_ms: cfg.sentinelPollMs, claude_provider: cfg.claudeProvider, gemini: Boolean(adapters.gemini) });
            return port;
        },
        stop() {
            stopping ??= (async () => {
                await sentinel.stop();
                await tank.stop();
                await orgCore.stop();
                if (server.listening) {
                    const closed = new Promise<void>((r) => server.close(() => r()));
                    server.closeIdleConnections(); // keep-alive ociosos (navegador del cpanel) no deben demorar el shutdown
                    await closed;
                }
                const close = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
                    try { await fn(); } catch (err) { logger.warn(`shutdown: ${label}`, { error: errorMessage(err) }); }
                };
                await close('store', () => store.close());
                await close('redis', () => redis.quit());
                await close('tenantsDb', () => tenantsDb.end());
                logger.info('xRoster detenido');
            })();
            return stopping;
        }
    };
}

function toRedisLike(r: Redis, logger: Logger): RedisLike & { quit(): Promise<unknown> } {
    r.on('error', (err: Error) => logger.warn('redis', { error: err.message }));
    return {
        scan: (cursor, match, pattern, count, n) => r.scan(cursor, match, pattern, count, n),
        hgetall: (key) => r.hgetall(key),
        quit: () => r.quit()
    };
}
