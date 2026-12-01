// Respuestas en el War Room de Axelrod, Atlas, Cerverus y Skipper. 100% deterministas (0 tokens): leen el estado vigente y los
// cortes persistidos por sus rutinas. La única escritura es `@Skipper deploy`, que solo crea una work_order.
import type { RosterStore } from '../db/store';
import type { AgentRequest, SpecialistAgent } from '../core/jarvis';
import { neutralize } from '../core/text';
import type { ProviderBudgetSnapshot } from '../org/budgetGuard';
import type { OrgCore } from '../org/core';
import { InvalidReleaseError, MAX_ROLLBACK_PLAN, createReleaseOrder, releaseTemplates, type ReleaseScope } from '../org/releaseOrders';
import { ACTIVE_STATUSES, type WorkOrderStatus } from '../org/workOrderStore';
import type { AuthFailureCounts } from '../web/auth';
import { ATLAS_AUDIT_FLAG, type AtlasAudit } from './atlas';
import { PROVIDER_LABEL, fmtPct, topAgents } from './axelrod';
import { CERVERUS_AUDIT_FLAG, CERVERUS_POSTURE_FLAG, type CerverusAudit, type CerverusPosture } from './cerverus';
import { DAY_MS, MIN_MS, listByStatus, oneLine, readJsonFlag } from './routineSupport';
import { SKIPPER_RELEASE_FLAG, type SkipperRelease } from './skipper';

const TOP_CONSUMERS = 3;
const MAX_ORDERS = 8;
const MAX_FINDINGS = 5;
const NO_DATA = 'sin datos';

export interface StaffChatOptions {
    core: Pick<OrgCore, 'budget' | 'workOrders' | 'stores'>;
    store: Pick<RosterStore, 'getFlag'>;
    /** 401/429 de login de cpanel-roster en la ventana (WebAuth). */
    authFailures: (windowMs: number) => AuthFailureCounts;
    releases: ReleaseScope;
    dryRun: boolean;
}

export type StaffChat = Record<'axelrod' | 'atlas' | 'cerverus' | 'skipper', SpecialistAgent>;

export function createStaffChat(o: StaffChatOptions): StaffChat {
    const agent = (name: keyof StaffChat, reply: (req: AgentRequest) => Promise<string[]>): SpecialistAgent =>
        ({ name, handle: async (req) => neutralize((await reply(req)).join('\n')) });
    return {
        axelrod: agent('axelrod', () => budgetLines(o)),
        atlas: agent('atlas', () => operationsLines(o)),
        cerverus: agent('cerverus', () => securityLines(o)),
        skipper: agent('skipper', (req) => (/^deploy\b/i.test(req.text.trim()) ? requestDeploy(o, req) : releaseLines(o)))
    };
}

/** `2026-12-01 09:00 UTC`; null si el corte falta o no tiene fecha válida. */
function stamp(cut: { generated_at?: unknown } | null): string | null {
    const at = Date.parse(String(cut?.generated_at ?? ''));
    return Number.isNaN(at) ? null : `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// ---------------- Axelrod ----------------

async function budgetLines({ core }: StaffChatOptions): Promise<string[]> {
    const { scheme, providers } = await core.budget.snapshot();
    return [
        `Presupuesto IA · base ${fmtPct(scheme.base_total_pct)} · flexible ${fmtPct(scheme.flexible_pct)} · reserva P0 ${fmtPct(scheme.emergency_reserve_pct)}`,
        ...providers.flatMap(providerLines)
    ];
}

function providerLines(p: ProviderBudgetSnapshot): string[] {
    const label = PROVIDER_LABEL[p.provider];
    if (p.fail_closed) return [`• ${label} · sin política (fail-closed): solo P0 o Dirección`];
    const usage = p.windows.map((w) => `${w.window} ${fmtPct(w.usage_pct)}`).join(' · ');
    const day = p.windows.find((w) => w.window === '24h');
    const top = (day ? topAgents(day) : []).slice(0, TOP_CONSUMERS).map((a) => `${a.agent_id} ${fmtPct(a.usage_pct)}`).join(' · ');
    return [`• ${label} · ${usage} · Modo Contención: ${p.contention_mode ? '🛑 ACTIVO' : 'no'}`, `   Top 24h: ${top || 'sin consumo'}`];
}

// ---------------- Atlas ----------------

const STATUS_LABEL: Partial<Record<WorkOrderStatus, string>> = { open: 'abierta', in_progress: 'en progreso', awaiting_risk_approval: 'espera aprobación', blocked: 'bloqueada' };

async function operationsLines({ core, store }: StaffChatOptions): Promise<string[]> {
    const [orders, audit] = await Promise.all([listByStatus(core, ACTIVE_STATUSES), readJsonFlag<Partial<AtlasAudit>>(store, ATLAS_AUDIT_FLAG)]);
    const n = (s: WorkOrderStatus): number => orders.filter((w) => w.status === s).length;
    const lines = [`Activas: ${orders.length} · abiertas ${n('open')} · en progreso ${n('in_progress')} · esperan aprobación ${n('awaiting_risk_approval')} · bloqueadas ${n('blocked')}`];
    orders.sort((a, b) => a.priority.localeCompare(b.priority) || a.created_at.getTime() - b.created_at.getTime());
    for (const w of orders.slice(0, MAX_ORDERS)) lines.push(`• ${w.code} · ${w.priority} · ${STATUS_LABEL[w.status]} · ${w.assigned_to} · ${oneLine(w.title, 80)}`);
    if (orders.length > MAX_ORDERS) lines.push(`• +${orders.length - MAX_ORDERS} más en cpanel-roster`);
    const at = stamp(audit);
    lines.push(at && audit
        ? `Último corte: ${at} · estancadas ${audit.stale ?? 0} · SLA vencido ${audit.sla_overdue ?? 0} · cerradas 24h ${audit.closed_24h ?? 0} · tickets ${audit.tickets?.open ?? 'n/d'}`
        : `Último corte: ${NO_DATA}`);
    return lines;
}

// ---------------- Cerverus ----------------

async function securityLines({ store, authFailures }: StaffChatOptions): Promise<string[]> {
    const [audit, posture] = await Promise.all([
        readJsonFlag<Partial<CerverusAudit>>(store, CERVERUS_AUDIT_FLAG), readJsonFlag<Partial<CerverusPosture>>(store, CERVERUS_POSTURE_FLAG)
    ]);
    const lines: string[] = [];
    const auditAt = stamp(audit);
    if (auditAt && audit) {
        const findings = audit.findings ?? [];
        lines.push(`Última auditoría: ${auditAt} · hallazgos ${findings.length} · sin evaluar ${audit.errors?.length ?? 0} · L2 24h ${audit.l2_events_24h ?? 0}`);
        for (const f of findings.slice(0, MAX_FINDINGS)) lines.push(`• ${f.probe} (${f.severity}): ${oneLine(f.detail, 120)}`);
    } else {
        lines.push(`Última auditoría: ${NO_DATA}`);
    }
    const postureAt = stamp(posture);
    const verdicts = Object.entries(posture?.verdicts ?? {}).map(([v, n]) => `${v} ${n}`).join(', ') || 'ninguno';
    lines.push(postureAt && posture
        ? `Postura semanal: ${postureAt} · L2 ${posture.l2_events ?? 0} · RBAC ${posture.rbac_denied ?? 0} · dictámenes: ${verdicts} · órdenes abiertas ${posture.open_work_orders ?? 0}`
        : `Postura semanal: ${NO_DATA}`);
    const auth = (ms: number): string => {
        const c = authFailures(ms);
        return `${c.unauthorized} × 401 · ${c.rate_limited} × 429`;
    };
    lines.push(`Accesos fallidos a cpanel-roster (desde el arranque):`, `• 15 min: ${auth(15 * MIN_MS)}`, `• 24 h: ${auth(DAY_MS)}`);
    return lines;
}

// ---------------- Skipper ----------------

const DEPLOY_USAGE = 'Uso: @Skipper deploy <template_id> <motivo y plan de rollback>';

async function releaseLines({ store, releases, dryRun }: StaffChatOptions): Promise<string[]> {
    const last = await readJsonFlag<Partial<SkipperRelease>>(store, SKIPPER_RELEASE_FLAG);
    const at = stamp(last);
    return [
        `Semaphore · Proyecto ${releases.projectId} · DRY-RUN: ${dryRun ? 'activo (no se dispara ninguna tarea)' : 'inactivo (ejecución real tras aprobación)'}`,
        ...releaseTemplates(releases).map((t) => `• [${t.id}] ${t.name}`),
        at && last
            ? `Último release: ${at} · ${last.kind} [${last.template_id}] ${oneLine(String(last.template_name ?? ''), 60)} · ${last.work_order}${last.dryRun ? ' · dry-run' : ''}${last.smoke ? ` · smoke ${last.smoke}` : ''}`
            : `Último release: ${NO_DATA}`,
        DEPLOY_USAGE
    ];
}

async function requestDeploy({ core, releases, dryRun }: StaffChatOptions, req: AgentRequest): Promise<string[]> {
    const [, rawId = '', plan = ''] = /^deploy\s*(\S*)\s*([\s\S]*)$/i.exec(req.text.trim()) ?? [];
    try {
        const wo = await createReleaseOrder(core.workOrders, releases, { requestedBy: req.senderPhone, channel: 'whatsapp' }, {
            // Solo el entero canónico: "016" o "1e1" no son un template.
            template_id: /^[1-9]\d{0,5}$/.test(rawId) ? Number(rawId) : undefined, rollback_plan: plan
        });
        return [
            `📦 ${wo.code} creada: ${wo.title}${dryRun ? ' [DRY-RUN]' : ''}`,
            'Sigue: preflight → RiskGate HIGH → dictamen de Cerverus → tu aprobación (CONFIRMAR RK-XXXX). Todavía no se ejecutó nada.'
        ];
    } catch (err) {
        if (!(err instanceof InvalidReleaseError)) throw err;
        const why = err.field === 'template_id'
            ? `template fuera de la whitelist (${releaseTemplates(releases).map((t) => t.id).join(', ')}).`
            : `falta el motivo/plan de rollback explícito (máx. ${MAX_ROLLBACK_PLAN} caracteres).`;
        return [`⛔ No se creó la orden: ${why}`, DEPLOY_USAGE];
    }
}
