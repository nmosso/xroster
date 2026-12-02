import { resolve } from 'node:path';
import { parseOwnerPhones } from './core/phone';
import { COMPONENT_LABEL, type Component } from './core/health';
import type { ProviderName } from './db/store';
import { parseTlsHost } from './tools/securityProbes';
import { APPROVED_PROJECT_ID, APPROVED_TEMPLATES, RETIRED_TEMPLATES } from './tools/semaphoreClient';

export type ClaudeProviderMode = 'cli' | 'api';

/** Configuración tipada de xRoster (REQ-2026-012 §5.3). 100% desde .env → portable a VM dedicada. */
export interface AppConfig {
    port: number;
    webhookSecret: string;
    commandGroupId: string;
    ownerPhones: Set<string>;
    evolutionApiUrl: string;
    evolutionApiKey: string;
    evolutionInstance: string;
    pgXrosterUrl: string;
    pgXserverRoUrl: string;
    redisUrl: string;
    sshKeyPath: string;
    sshUser: string;
    sshTimeoutMs: number;
    xplanningRepoUrl: string;
    xplanningBranch: 'main';
    xplanningGitToken: string | null;
    xplanningLocalDir: string;
    geminiApiKey: string | null;
    geminiModelFast: string;
    claudeProvider: ClaudeProviderMode;
    anthropicApiKey: string | null;
    claudeModel: string;
    sentinelPollMs: number;
    sentinelAlertCooldownMs: number;
    sentinelStormThreshold: number;
    /** Componentes que generan push a WhatsApp; el resto solo persiste en `sentinel_alert_state`. */
    sentinelNotifyComponents: Component[];
    /** Recordatorios periódicos por cooldown de incidentes ya notificados. */
    sentinelNotifyReminders: boolean;
    /** Gracia antes del primer aviso: proxmox/xmanager/multicast/streamer. */
    sentinelVmGraceMs: number;
    /** Gracia antes del primer aviso: ird. */
    sentinelIrdGraceMs: number;
    tankServiceUnits: string | null;
    /** cpanel-roster (REQ-2026-013). Sin password o secret → `/api/*` responde 503 (fail-closed). */
    web: WebConfig;
    /** Semilla de budget_policies (REQ-2026-015 §5.1). null = sin definir: no se siembra y BudgetGuard queda fail-closed. */
    budgetLimits: BudgetLimits;
    /** Auditoría de superficie de Cerverus (REQ-2026-016 §5). */
    cerverus: CerverusConfig;
    /** Semaphore UI + Skipper (REQ-2026-017 §5). Sin credenciales, todo preflight queda bloqueado (fail-closed). */
    semaphore: SemaphoreConfig;
    skipper: SkipperConfig;
    /** xManager de cada cabecera (REQ-2026-021). Sin apiKey, diagnóstico y reinicio de canales quedan cerrados (fail-closed). */
    xmanager: XManagerConfig;
    /** API M2M / MCP xRoster (REQ-2026-020). Sin token → /api/m2m/v1/* responde 503 (fail-closed). */
    m2mToken: string | null;
    /** Variables SEMAPHORE_TEMPLATE_* para overrides del catálogo declarativo. */
    releaseTemplateEnv: Record<string, string | undefined>;
    /** Configuración legada fuera del alcance de Skipper que se ignora (con aviso al arranque) en vez de abortar. */
    ignoredLegacyEnv: string[];
}

export interface XManagerConfig {
    port: number;
    apiKey: string | null;
}

export interface SemaphoreConfig {
    url: string;
    apiToken: string | null;
    /** Fallback opcional por login si no hay token. */
    user: string | null;
    password: string | null;
    projectId: number;
    allowedTemplates: number[];
}

export interface SkipperConfig {
    /** true salvo SKIPPER_DRY_RUN=false exacto. */
    dryRun: boolean;
    taskTimeoutMs: number;
    smokeTimeoutMs: number;
}

export interface CerverusConfig {
    /** `host[:puerto]`; null = probe TLS omitido. */
    tlsHost: string | null;
    tlsMinDays: number;
    /** URL externa bajo /internal/ que debe responder 403; null = probe omitido. */
    internalCheckUrl: string | null;
    authFailThreshold: number;
    authP0Threshold: number;
    /** Archivo de entorno cuyos permisos se auditan (el mismo que carga src/index.ts). */
    envFilePath: string;
}

export type BudgetLimits = Record<ProviderName, { window5h: number | null; window24h: number | null }>;

export interface WebConfig {
    user: string;
    password: string | null;
    sessionSecret: string | null;
    cookieSecure: boolean;
}

export class ConfigError extends Error {
    constructor(readonly problems: string[]) {
        super(`Configuración inválida:\n- ${problems.join('\n- ')}`);
        this.name = 'ConfigError';
    }
}

type Env = Record<string, string | undefined>;

/** `Secure` por defecto en producción; `'false'`/`'true'` explícitos ganan. */
function cookieSecure(raw: string, nodeEnv: string): boolean {
    if (raw.toLowerCase() === 'false') return false;
    if (raw.toLowerCase() === 'true') return true;
    return nodeEnv === 'production';
}

export function loadConfig(env: Env): AppConfig {
    const problems: string[] = [];
    const str = (k: string): string => (env[k] ?? '').trim();
    const opt = (k: string): string | null => str(k) || null;
    const req = (k: string): string => {
        const v = str(k);
        if (!v) problems.push(`${k} es obligatoria`);
        return v;
    };
    const int = (k: string, def: number, min: number): number => {
        const raw = str(k);
        if (!raw) return def;
        if (!/^\d+$/.test(raw) || Number(raw) < min) {
            problems.push(`${k} debe ser un entero >= ${min} (valor: "${raw}")`);
            return def;
        }
        return Number(raw);
    };

    const bool = (k: string, def: boolean): boolean => {
        const raw = str(k).toLowerCase();
        if (!raw) return def;
        if (raw !== 'true' && raw !== 'false') {
            problems.push(`${k} debe ser "true" o "false" (valor: "${raw}")`);
            return def;
        }
        return raw === 'true';
    };
    const components = (k: string, def: Component[]): Component[] => {
        const items = str(k).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (items.length === 0) return def;
        const invalid = items.filter((c) => !Object.hasOwn(COMPONENT_LABEL, c));
        if (invalid.length > 0) {
            problems.push(`${k} solo admite ${Object.keys(COMPONENT_LABEL).join(', ')} (inválidos: "${invalid.join(', ')}")`);
            return def;
        }
        return [...new Set(items as Component[])];
    };

    const tokens = (k: string): number | null => {
        const n = int(k, 0, 0);
        if (!Number.isSafeInteger(n)) {
            problems.push(`${k} excede el entero máximo admitido`);
            return null;
        }
        return n > 0 ? n : null;
    };
    const budgetFor = (prefix: string): BudgetLimits[ProviderName] => {
        const window5h = tokens(`${prefix}_5H_TOKENS`);
        const window24h = tokens(`${prefix}_24H_TOKENS`);
        if (window5h !== null && window24h !== null && window24h < window5h) problems.push(`${prefix}_24H_TOKENS no puede ser menor que ${prefix}_5H_TOKENS`);
        return { window5h, window24h };
    };

    const webhookSecret = req('XROSTER_WEBHOOK_SECRET');
    if (webhookSecret && webhookSecret.length < 16) problems.push('XROSTER_WEBHOOK_SECRET debe tener al menos 16 caracteres');

    const commandGroupId = req('WHATSAPP_COMMAND_GROUP_ID');
    if (commandGroupId && !/^[0-9]+(-[0-9]+)?@g\.us$/.test(commandGroupId)) problems.push('WHATSAPP_COMMAND_GROUP_ID debe ser un JID de grupo (…@g.us)');

    const ownersRaw = req('OWNER_WHATSAPP_PHONES');
    const ownerPhones = parseOwnerPhones(ownersRaw);
    if (ownersRaw && ownerPhones.size === 0) problems.push('OWNER_WHATSAPP_PHONES no contiene teléfonos E.164 válidos');

    const claudeRaw = str('CLAUDE_PROVIDER') || 'cli';
    if (claudeRaw !== 'cli' && claudeRaw !== 'api') problems.push(`CLAUDE_PROVIDER debe ser "cli" o "api" (valor: "${claudeRaw}")`);
    const claudeProvider: ClaudeProviderMode = claudeRaw === 'api' ? 'api' : 'cli';
    const anthropicApiKey = opt('ANTHROPIC_API_KEY');
    if (claudeProvider === 'api' && !anthropicApiKey) problems.push('ANTHROPIC_API_KEY es obligatoria con CLAUDE_PROVIDER=api');

    const branch = str('XPLANNING_BRANCH') || 'main';
    if (branch !== 'main') problems.push('XPLANNING_BRANCH debe ser "main" (Shikamaru solo sincroniza main)');

    const tlsHost = opt('CERVERUS_TLS_HOST');
    if (tlsHost && !parseTlsHost(tlsHost)) problems.push('CERVERUS_TLS_HOST debe ser host[:puerto], sin esquema');
    const internalCheckUrl = opt('CERVERUS_INTERNAL_CHECK_URL');
    if (internalCheckUrl && !/^https?:\/\/[^\s/]+/i.test(internalCheckUrl)) problems.push('CERVERUS_INTERNAL_CHECK_URL debe ser una URL http(s)');
    const authFailThreshold = int('CERVERUS_AUTH_FAIL_THRESHOLD', 10, 1);
    const authP0Threshold = int('CERVERUS_AUTH_P0_THRESHOLD', 20, 1);
    if (authP0Threshold < authFailThreshold) problems.push('CERVERUS_AUTH_P0_THRESHOLD no puede ser menor que CERVERUS_AUTH_FAIL_THRESHOLD');

    const semaphoreUrl = str('SEMAPHORE_URL') || 'http://100.64.0.14:3000';
    // El valor no se repite en el mensaje: podría traer credenciales embebidas.
    if (!/^https?:\/\/[^\s/@]+(\/[^\s@]*)?$/i.test(semaphoreUrl)) problems.push('SEMAPHORE_URL debe ser una URL http(s) sin credenciales');
    const semaphoreProjectId = int('SEMAPHORE_PROJECT_ID', APPROVED_PROJECT_ID, 1);
    if (semaphoreProjectId !== APPROVED_PROJECT_ID) problems.push(`SEMAPHORE_PROJECT_ID solo admite el proyecto aprobado ${APPROVED_PROJECT_ID} (REQ-2026-017 §3)`);
    const approved = Object.keys(APPROVED_TEMPLATES);
    const templatesListed = str('SEMAPHORE_ALLOWED_TEMPLATES').split(',').map((s) => s.trim()).filter(Boolean);
    // 12/14 (Proxmox Iptables, xServerSQL) salieron del alcance de Skipper: si quedaron en un .env viejo se ignoran, no abortan.
    const retiredListed = [...new Set(templatesListed.filter((t) => Object.hasOwn(RETIRED_TEMPLATES, t)))];
    const templatesRaw = templatesListed.filter((t) => !retiredListed.includes(t));
    if (templatesRaw.some((t) => !approved.includes(t))) problems.push(`SEMAPHORE_ALLOWED_TEMPLATES solo admite ${approved.join(', ')} (REQ-2026-017 §3)`);

    const xmanagerPort = int('XMANAGER_INTERNAL_PORT', 3000, 1);
    if (xmanagerPort > 65_535) problems.push('XMANAGER_INTERNAL_PORT debe ser un puerto válido (1..65535)');

    const cfg: AppConfig = {
        port: int('PORT', 3900, 0),
        webhookSecret,
        commandGroupId,
        ownerPhones,
        evolutionApiUrl: req('EVOLUTION_API_URL'),
        evolutionApiKey: req('EVOLUTION_API_KEY'),
        evolutionInstance: req('EVOLUTION_INSTANCE_NAME'),
        pgXrosterUrl: req('PG_XROSTER_URL'),
        pgXserverRoUrl: req('PG_XSERVER_RO_URL'),
        redisUrl: req('REDIS_URL'),
        sshKeyPath: str('SSH_KEY_PATH') || '/run/secrets/ssh_key',
        sshUser: str('SSH_USER') || 'root',
        sshTimeoutMs: int('SSH_TIMEOUT_MS', 8000, 1000),
        xplanningRepoUrl: str('XPLANNING_REPO_URL') || 'https://github.com/nmosso/xPlanning.git',
        xplanningBranch: 'main',
        xplanningGitToken: opt('XPLANNING_GIT_TOKEN'),
        xplanningLocalDir: str('XPLANNING_LOCAL_DIR') || '/data/xPlanning',
        geminiApiKey: opt('GEMINI_API_KEY'),
        geminiModelFast: str('GEMINI_MODEL_FAST') || 'gemini-2.5-flash',
        claudeProvider,
        anthropicApiKey,
        claudeModel: str('CLAUDE_MODEL') || 'claude-sonnet-4-5',
        sentinelPollMs: int('SENTINEL_POLL_MS', 60_000, 1000),
        sentinelAlertCooldownMs: int('SENTINEL_ALERT_COOLDOWN_MS', 1_800_000, 0),
        sentinelStormThreshold: int('SENTINEL_STORM_THRESHOLD', 3, 1),
        sentinelNotifyComponents: components('SENTINEL_NOTIFY_COMPONENTS', ['proxmox']),
        sentinelNotifyReminders: bool('SENTINEL_NOTIFY_REMINDERS', false),
        sentinelVmGraceMs: int('SENTINEL_VM_GRACE_MS', 120_000, 0),
        sentinelIrdGraceMs: int('SENTINEL_IRD_GRACE_MS', 600_000, 0),
        tankServiceUnits: opt('TANK_SERVICE_UNITS'),
        budgetLimits: { gemini: budgetFor('BUDGET_GEMINI'), claude: budgetFor('BUDGET_CLAUDE') },
        cerverus: {
            tlsHost, internalCheckUrl, authFailThreshold, authP0Threshold,
            tlsMinDays: int('CERVERUS_TLS_MIN_DAYS', 15, 1),
            envFilePath: str('XROSTER_ENV_FILE') || resolve(process.cwd(), '../.env.roster')
        },
        semaphore: {
            url: semaphoreUrl, apiToken: opt('SEMAPHORE_API_TOKEN'), user: opt('SEMAPHORE_USER'), password: env['SEMAPHORE_PASSWORD'] || null,
            projectId: semaphoreProjectId, allowedTemplates: [...new Set((templatesListed.length > 0 ? templatesRaw : approved).map(Number))]
        },
        skipper: {
            dryRun: str('SKIPPER_DRY_RUN') !== 'false',
            taskTimeoutMs: int('SKIPPER_TASK_TIMEOUT_MS', 300_000, 1000),
            smokeTimeoutMs: int('SKIPPER_SMOKE_TIMEOUT_MS', 8000, 100)
        },
        web: {
            user: str('ROSTER_WEB_USER') || 'admin',
            // La password no se recorta: los espacios pueden ser parte de la clave.
            password: env['ROSTER_WEB_PASSWORD'] ? env['ROSTER_WEB_PASSWORD'] : null,
            sessionSecret: opt('ROSTER_SESSION_SECRET'),
            cookieSecure: cookieSecure(str('ROSTER_COOKIE_SECURE'), str('NODE_ENV'))
        },
        xmanager: { port: xmanagerPort, apiKey: opt('XMANAGER_APIKEY') },
        m2mToken: opt('XROSTER_M2M_TOKEN'),
        releaseTemplateEnv: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('SEMAPHORE_TEMPLATE_'))),
        ignoredLegacyEnv: retiredListed.map((t) => `SEMAPHORE_ALLOWED_TEMPLATES=${t} (${RETIRED_TEMPLATES[Number(t)]})`)
    };
    if (problems.length > 0) throw new ConfigError(problems);
    return cfg;
}
