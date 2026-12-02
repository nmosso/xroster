import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, errorText } from '../api';
import type {
    Priority, RiskApproval, RiskApprovalStatus, RiskDimensionId, SecurityVerdict, WorkOrderDetail, WorkOrderEvent, WorkOrderEventType,
    WorkOrderStatus, WorkOrderSummary
} from '../types';
import { fmtDateTime, fmtDuration, useInterval, useNow } from '../format';
import { Badge, Banner, ConfirmDialog, Empty, PageHeader } from '../components/ui';

type Tone = 'ok' | 'warn' | 'down' | 'info' | 'muted' | 'violet';

const LIMIT = 100;
const AGENTS = ['jarvis', 'atlas', 'axelrod', 'shikamaru', 'cerverus', 'sentinel', 'tank', 'skipper'];
const PRIORITIES: Priority[] = ['P0', 'P1', 'P2', 'P3'];
const STATUSES: WorkOrderStatus[] = ['open', 'in_progress', 'awaiting_risk_approval', 'blocked', 'done', 'cancelled'];
const STATUS_LABEL: Record<WorkOrderStatus, string> = {
    open: 'Abierta', in_progress: 'En progreso', awaiting_risk_approval: 'Espera aprobación', blocked: 'Bloqueada', done: 'Cerrada', cancelled: 'Cancelada'
};
const STATUS_TONE: Record<WorkOrderStatus, Tone> = {
    open: 'info', in_progress: 'violet', awaiting_risk_approval: 'warn', blocked: 'down', done: 'ok', cancelled: 'muted'
};
const PRIORITY_TONE: Record<Priority, Tone> = { P0: 'down', P1: 'warn', P2: 'info', P3: 'muted' };
const EVENT_LABEL: Record<WorkOrderEventType, string> = {
    created: 'Creada', claimed: 'Reclamada', handoff: 'Derivada', comment: 'Comentario', security_review: 'Dictamen de seguridad',
    risk_requested: 'Aprobación solicitada', status_changed: 'Cambio de estado', closed: 'Cierre'
};
const DIMENSIONS: { id: RiskDimensionId; label: string }[] = [
    { id: 'impact', label: 'Impacto' },
    { id: 'reversibility', label: 'Reversibilidad' },
    { id: 'exposure', label: 'Exposición' },
    { id: 'security', label: 'Seguridad' },
    { id: 'budget', label: 'Presupuesto' }
];
const LEVEL_TONE: Record<string, Tone> = { LOW: 'ok', MEDIUM: 'warn', HIGH: 'down' };
const LEVEL_LABEL: Record<string, string> = { LOW: 'Bajo', MEDIUM: 'Medio', HIGH: 'Alto' };
const VERDICT: Record<SecurityVerdict, { label: string; tone: Tone }> = {
    PASS: { label: 'Aprobado', tone: 'ok' },
    PASS_WITH_NOTES: { label: 'Aprobado con notas', tone: 'warn' },
    VETO_REQUIRES_HUMAN_OVERRIDE: { label: 'VETO', tone: 'down' }
};
const RISK_LABEL: Record<RiskApprovalStatus, string> = {
    pending: 'Expirada', confirmed: 'Confirmada', cancelled: 'Cancelada', expired: 'Expirada', failed: 'Falló'
};
const RISK_TONE: Record<RiskApprovalStatus, Tone> = { pending: 'muted', confirmed: 'ok', cancelled: 'muted', expired: 'muted', failed: 'down' };

const hasVeto = (a: RiskApproval): boolean => a.security_review?.verdict === 'VETO_REQUIRES_HUMAN_OVERRIDE';
const needsReview = (a: RiskApproval): boolean => a.risk_level === 'HIGH' && !a.security_review;

const text = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : JSON.stringify(v));
const statusLabel = (v: unknown): string => STATUS_LABEL[v as WorkOrderStatus] ?? text(v);

function eventDetail(e: WorkOrderEvent): string {
    const d = e.details ?? {};
    switch (e.event_type) {
        case 'comment': return text(d['text']);
        case 'created': return `Para ${e.to_agent ?? '—'} · ${text(d['priority'])}`;
        case 'handoff': return [`${e.from_agent ?? '—'} → ${e.to_agent ?? '—'}`, text(d['note'] ?? d['reason'])].filter(Boolean).join(' · ');
        case 'status_changed':
        case 'closed': return [`${statusLabel(d['from'])} → ${statusLabel(d['to'])}`, text(d['note'] ?? d['reason'])].filter(Boolean).join(' · ');
        case 'risk_requested': return [text(d['approval_code']), text(d['tool_id']), text(d['risk_level'])].filter(Boolean).join(' · ');
        case 'security_review': return [text(d['approval_code']), VERDICT[d['verdict'] as SecurityVerdict]?.label ?? text(d['verdict']), text(d['notes'])].filter(Boolean).join(' · ');
        default: return '';
    }
}

function RiskCard({ a, now, order, onOpenOrder, onDecide }: {
    a: RiskApproval; now: number; order: WorkOrderSummary | undefined; onOpenOrder: (code: string) => void;
    onDecide: (a: RiskApproval, action: 'confirm' | 'cancel') => void;
}) {
    const left = new Date(a.expires_at).getTime() - now;
    const ttl = Math.max(1, new Date(a.expires_at).getTime() - new Date(a.created_at).getTime());
    const expired = left <= 0;
    const blocked = needsReview(a);
    return (
        <article className={`approval-card ${left < 60_000 || hasVeto(a) ? 'urgent' : ''}`}>
            <header>
                <code className="approval-code">{a.code}</code>
                <Badge tone={LEVEL_TONE[a.risk_level] ?? 'muted'}>Riesgo {a.risk_level}</Badge>
                <span className={`countdown ${expired ? 'muted' : left < 60_000 ? 'down-text' : 'warn-text'}`} aria-live="off">
                    {expired ? 'Expirada' : `Expira en ${fmtDuration(left)}`}
                </span>
            </header>
            <div className="ttl-bar" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, (left / ttl) * 100))}%` }} /></div>
            <p className="approval-summary">{a.summary}</p>
            <dl className="approval-meta">
                <div><dt>Solicita</dt><dd className="cap">{a.agent_id}</dd></div>
                <div><dt>Herramienta</dt><dd><code>{a.tool_id}</code></dd></div>
                <div><dt>Solicitada</dt><dd>{fmtDateTime(a.created_at)}</dd></div>
                <div><dt>Work order</dt><dd>{order ? <button type="button" className="link" onClick={() => onOpenOrder(order.code)}>{order.code}</button> : a.work_order_id ? 'Fuera del listado' : '—'}</dd></div>
            </dl>
            <ul className="risk-dims" aria-label="Dimensiones de riesgo">
                {DIMENSIONS.map(({ id, label }) => {
                    const d = a.risk_analysis?.[id];
                    return (
                        <li key={id}>
                            <span>{label}</span>
                            <Badge tone={LEVEL_TONE[d?.level ?? ''] ?? 'muted'}>{LEVEL_LABEL[d?.level ?? ''] ?? 'Sin dato'}</Badge>
                            <span className="muted">{d?.note || '—'}</span>
                        </li>
                    );
                })}
            </ul>
            <details>
                <summary>Parámetros de la acción</summary>
                <pre className="json">{JSON.stringify(a.action_payload, null, 2)}</pre>
            </details>
            {a.security_review ? (
                <div className={`verdict ${hasVeto(a) ? 'is-veto' : ''}`}>
                    <span>Cerverus <Badge tone={VERDICT[a.security_review.verdict]?.tone ?? 'muted'}>{VERDICT[a.security_review.verdict]?.label ?? a.security_review.verdict}</Badge></span>
                    <p>{a.security_review.notes || 'Sin notas.'}</p>
                    <small className="muted">{fmtDateTime(a.security_review.reviewed_at)}</small>
                </div>
            ) : (
                <p className={blocked ? 'warn-text' : 'muted'}>{blocked ? 'Falta el dictamen de Cerverus: no se puede confirmar todavía.' : 'Sin dictamen de Cerverus (no es obligatorio en riesgo medio).'}</p>
            )}
            <div className="approval-actions">
                <button type="button" className="btn ghost" disabled={expired} onClick={() => onDecide(a, 'cancel')}>Cancelar</button>
                <button type="button" className={`btn ${hasVeto(a) ? 'danger' : 'primary'}`} disabled={expired || blocked} onClick={() => onDecide(a, 'confirm')}>Confirmar</button>
            </div>
        </article>
    );
}

function DetailPanel({ detail, onClose }: { detail: WorkOrderDetail; onClose: () => void }) {
    const w = detail.work_order;
    return (
        <aside className="panel wo-detail" aria-label={`Detalle de ${w.code}`}>
            <div className="panel-head">
                <h2><code className="approval-code">{w.code}</code></h2>
                <button type="button" className="link" onClick={onClose}>Cerrar detalle</button>
            </div>
            <p>{w.title}</p>
            <div className="filters">
                <Badge tone={PRIORITY_TONE[w.priority]}>{w.priority}</Badge>
                <Badge tone={STATUS_TONE[w.status]}>{STATUS_LABEL[w.status]}</Badge>
            </div>
            <dl className="approval-meta">
                <div><dt>Creada por</dt><dd className="cap">{w.created_by}</dd></div>
                <div><dt>Asignada a</dt><dd className="cap">{w.assigned_to}</dd></div>
                <div><dt>Creada</dt><dd>{fmtDateTime(w.created_at)}</dd></div>
                <div><dt>Reclamada</dt><dd>{fmtDateTime(w.claimed_at)}</dd></div>
                <div><dt>Cerrada</dt><dd>{fmtDateTime(w.closed_at)}</dd></div>
                <div><dt>Derivaciones</dt><dd>{w.hop_count} de {w.max_hops}</dd></div>
            </dl>
            {Object.keys(w.payload ?? {}).length > 0 && <details><summary>Datos de la orden</summary><pre className="json">{JSON.stringify(w.payload, null, 2)}</pre></details>}
            {w.result && <details><summary>Resultado</summary><pre className="json">{JSON.stringify(w.result, null, 2)}</pre></details>}
            <h3>Historial ({detail.events.length})</h3>
            {detail.events.length === 0 ? <Empty>La orden no tiene eventos.</Empty> : (
                <ol className="timeline">
                    {detail.events.map((e) => (
                        <li key={e.id} className={`tl-${e.event_type}`}>
                            <div><strong>{EVENT_LABEL[e.event_type] ?? e.event_type}</strong> <span className="muted cap">{e.actor_id}</span></div>
                            {eventDetail(e) && <p>{eventDetail(e)}</p>}
                            <time className="muted" dateTime={e.created_at}>{fmtDateTime(e.created_at)}</time>
                        </li>
                    ))}
                </ol>
            )}
        </aside>
    );
}

/**
 * Espejo de APPROVED_TEMPLATES (src/tools/semaphoreClient.ts, Proyecto 1); la API valida igualmente. Solo stack xManager:
 * Proxmox Iptables (12) y xServerSQL (14) se despliegan por IA o manualmente, fuera de Skipper.
 */
const RELEASE_TEMPLATES: { id: number; name: string }[] = [
    { id: 9, name: '1: xClientSQL Limited' },
    { id: 10, name: 'A: xManager All Servers' },
    { id: 11, name: 'A: xClientSQL All Servers' },
    { id: 13, name: '1: xManager Limited' },
    { id: 15, name: '9: :Loon xClientSQL Limited' }
];

function ReleaseForm({ onCreated, onError, onClose }: { onCreated: (code: string) => Promise<void>; onError: (err: unknown) => void; onClose: () => void }) {
    const [templateId, setTemplateId] = useState('');
    const [plan, setPlan] = useState('');
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const ready = templateId !== '' && plan.trim() !== '';

    async function submit(e: FormEvent) {
        e.preventDefault();
        if (!ready || busy) return;
        setBusy(true);
        try {
            const message = note.trim();
            const r = await api.createRelease({ template_id: Number(templateId), rollback_plan: plan.trim(), ...(message ? { message } : {}) });
            await onCreated(r.work_order.code);
        } catch (err) {
            onError(err);
            setBusy(false);
        }
    }

    return (
        <form className="panel release-form" aria-label="Nuevo release" onSubmit={(e) => void submit(e)}>
            <h2>Nuevo release · Proyecto 1</h2>
            <label>
                <span>Template de Semaphore</span>
                <select required value={templateId} disabled={busy} onChange={(e) => setTemplateId(e.target.value)}>
                    <option value="">Elegí un template</option>
                    {RELEASE_TEMPLATES.map((t) => <option key={t.id} value={t.id}>[{t.id}] {t.name}</option>)}
                </select>
            </label>
            <label>
                <span>Plan de rollback (obligatorio)</span>
                <textarea required rows={3} maxLength={2000} value={plan} disabled={busy} onChange={(e) => setPlan(e.target.value)} />
            </label>
            <label>
                <span>Nota (opcional)</span>
                <input maxLength={1000} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
            </label>
            <p className="muted">Crea la orden para Skipper. No ejecuta nada: faltan preflight, dictamen de Cerverus y tu aprobación en Risk Gate.</p>
            <div className="approval-actions">
                <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>Descartar</button>
                <button type="submit" className="btn primary" disabled={busy || !ready}>{busy ? 'Creando…' : 'Crear release'}</button>
            </div>
        </form>
    );
}

type Decision = { approval: RiskApproval; action: 'confirm' | 'cancel' };

export function WorkOrdersView() {
    const [assignedTo, setAssignedTo] = useState('');
    const [status, setStatus] = useState<WorkOrderStatus | ''>('');
    const [priority, setPriority] = useState<Priority | ''>('');
    const [orders, setOrders] = useState<WorkOrderSummary[] | null>(null);
    const [selected, setSelected] = useState<string | null>(null);
    const [detail, setDetail] = useState<WorkOrderDetail | null>(null);
    const [pending, setPending] = useState<RiskApproval[] | null>(null);
    const [history, setHistory] = useState<RiskApproval[]>([]);
    const [offset, setOffset] = useState(0);
    const now = useNow(1000, offset);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<{ tone: 'ok' | 'info' | 'error'; text: string } | null>(null);
    const [dialog, setDialog] = useState<Decision | null>(null);
    const [override, setOverride] = useState(false);
    const [busy, setBusy] = useState(false);
    const [releasing, setReleasing] = useState(false);
    // Descarta respuestas viejas cuando cambian los filtros o la orden elegida antes de que lleguen.
    const ordersSeq = useRef(0);
    const detailSeq = useRef(0);

    const loadOrders = useCallback(async () => {
        const seq = ++ordersSeq.current;
        try {
            const r = await api.workOrders({ assignedTo, status, priority, limit: LIMIT });
            if (seq === ordersSeq.current) setOrders(r.work_orders);
        } catch (err) {
            if (seq === ordersSeq.current) setError(errorText(err));
        }
    }, [assignedTo, status, priority]);

    const loadDetail = useCallback(async () => {
        const seq = ++detailSeq.current;
        if (!selected) {
            setDetail(null);
            return;
        }
        try {
            const d = await api.workOrder(selected);
            if (seq === detailSeq.current) setDetail(d);
        } catch (err) {
            if (seq !== detailSeq.current) return;
            setError(errorText(err));
            setSelected(null);
        }
    }, [selected]);

    const loadRisk = useCallback(async () => {
        try {
            const [p, all] = await Promise.all([api.riskApprovals('pending', LIMIT), api.riskApprovals('all', 20)]);
            const serverNow = new Date(p.server_time).getTime();
            const live = p.approvals.filter((a) => new Date(a.expires_at).getTime() > serverNow);
            const liveCodes = new Set(live.map((a) => a.code));
            setPending(live);
            setHistory(all.approvals.filter((a) => !liveCodes.has(a.code)));
            setOffset(serverNow - Date.now());
        } catch (err) {
            setError(errorText(err));
        }
    }, []);

    useEffect(() => { void loadOrders(); }, [loadOrders]);
    useEffect(() => { void loadDetail(); }, [loadDetail]);
    useEffect(() => { void loadRisk(); }, [loadRisk]);
    useInterval(() => { void loadRisk(); }, 10_000);
    useInterval(() => { void loadOrders(); void loadDetail(); }, 30_000);

    function openDialog(approval: RiskApproval, action: 'confirm' | 'cancel') {
        setOverride(false);
        setDialog({ approval, action });
    }

    async function decide() {
        if (!dialog) return;
        const { approval, action } = dialog;
        const vetoed = action === 'confirm' && hasVeto(approval);
        if (vetoed && !override) return;
        setBusy(true);
        setError(null);
        try {
            const r = await api.decideRisk(approval.code, action, vetoed && override);
            const suffix = r.notified ? '' : ' (no se pudo avisar al War Room)';
            setNotice({ tone: r.outcome === 'failed' ? 'error' : 'ok', text: `${r.code}: ${r.message}${suffix}` });
        } catch (err) {
            setNotice(null);
            setError(errorText(err));
        } finally {
            setDialog(null);
            setOverride(false);
            setBusy(false);
            await Promise.all([loadRisk(), loadOrders(), loadDetail()]);
        }
    }

    async function releaseCreated(code: string) {
        setReleasing(false);
        setError(null);
        setNotice({ tone: 'ok', text: `${code} creada para Skipper. Tras el preflight aparecerá en Risk Gate para tu decisión.` });
        await Promise.all([loadOrders(), loadRisk()]);
        setSelected(code);
    }

    const filtered = assignedTo !== '' || status !== '' || priority !== '';
    const vetoDialog = dialog !== null && dialog.action === 'confirm' && hasVeto(dialog.approval);
    const shown = detail && detail.work_order.code === selected ? detail : null;

    return (
        <>
            <PageHeader title="Work Orders y Risk Gate" subtitle="Órdenes entre funcionarios y acciones de riesgo que esperan a Dirección">
                <button type="button" className="btn primary" aria-expanded={releasing} onClick={() => setReleasing((v) => !v)}>+ Nuevo Release (Semaphore)</button>
            </PageHeader>
            {error && <Banner tone="error" onClose={() => setError(null)}>{error}</Banner>}
            {notice && <Banner tone={notice.tone} onClose={() => setNotice(null)}>{notice.text}</Banner>}
            {releasing && (
                <ReleaseForm onCreated={releaseCreated} onError={(err) => { setNotice(null); setError(errorText(err)); }} onClose={() => setReleasing(false)} />
            )}

            <section className="approvals-section">
                <h2>Risk Gate pendiente{pending && pending.length > 0 ? ` (${pending.length})` : ''}</h2>
                {!pending ? (!error && <p className="muted">Cargando aprobaciones…</p>) : pending.length === 0 ? (
                    <Empty>No hay acciones de riesgo esperando decisión.</Empty>
                ) : (
                    <div className="approval-grid">
                        {pending.map((a) => (
                            <RiskCard key={a.code} a={a} now={now} order={orders?.find((o) => o.id === a.work_order_id)} onOpenOrder={setSelected} onDecide={openDialog} />
                        ))}
                    </div>
                )}
            </section>

            <div className={selected ? 'two-col wide-left wo-layout' : 'wo-layout'}>
                <section className="panel">
                    <div className="panel-head">
                        <h2>Órdenes de trabajo</h2>
                        {orders && <span className="muted">{orders.length === LIMIT ? `Últimas ${LIMIT}` : orders.length}</span>}
                    </div>
                    <div className="filters">
                        <select value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)} aria-label="Filtrar por asignado">
                            <option value="">Todos los funcionarios</option>
                            {AGENTS.map((a) => <option key={a} value={a}>{a[0]!.toUpperCase() + a.slice(1)}</option>)}
                        </select>
                        <select value={status} onChange={(e) => setStatus(e.target.value as WorkOrderStatus | '')} aria-label="Filtrar por estado">
                            <option value="">Todos los estados</option>
                            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                        </select>
                        <select value={priority} onChange={(e) => setPriority(e.target.value as Priority | '')} aria-label="Filtrar por prioridad">
                            <option value="">Todas las prioridades</option>
                            {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                        </select>
                    </div>
                    {!orders ? (!error && <p className="muted">Cargando órdenes…</p>) : orders.length === 0 ? (
                        <Empty>{filtered ? 'Ninguna orden coincide con el filtro.' : 'Todavía no hay órdenes de trabajo. Sentinel las abre ante caídas confirmadas.'}</Empty>
                    ) : (
                        <div className="table-wrap">
                            <table>
                                <thead><tr><th>Código</th><th>Prioridad</th><th>Estado</th><th>Título</th><th>Creada por</th><th>Asignada a</th><th className="num">Eventos</th><th>Actualizada</th></tr></thead>
                                <tbody>
                                    {orders.map((o) => (
                                        <tr key={o.id} className={o.code === selected ? 'row-selected' : ''}>
                                            <td><button type="button" className="link" aria-pressed={o.code === selected} onClick={() => setSelected(o.code)}><code>{o.code}</code></button></td>
                                            <td><Badge tone={PRIORITY_TONE[o.priority]}>{o.priority}</Badge></td>
                                            <td><Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge></td>
                                            <td className="clip" title={o.title}>{o.title}</td>
                                            <td className="cap">{o.created_by}</td>
                                            <td className="cap">{o.assigned_to}</td>
                                            <td className="num">{o.event_count}</td>
                                            <td className="nowrap">{fmtDateTime(o.updated_at)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </section>
                {selected && (shown ? <DetailPanel detail={shown} onClose={() => setSelected(null)} /> : <aside className="panel"><p className="muted">Cargando {selected}…</p></aside>)}
            </div>

            {history.length > 0 && (
                <section className="panel">
                    <h2>Decisiones recientes del Risk Gate</h2>
                    <div className="table-wrap">
                        <table>
                            <thead><tr><th>Código</th><th>Estado</th><th>Riesgo</th><th>Solicita</th><th>Resumen</th><th>Decidida por</th><th>Fecha</th></tr></thead>
                            <tbody>
                                {history.map((a) => (
                                    <tr key={a.code}>
                                        <td><code>{a.code}</code></td>
                                        <td><Badge tone={RISK_TONE[a.status]}>{RISK_LABEL[a.status]}</Badge></td>
                                        <td><Badge tone={LEVEL_TONE[a.risk_level] ?? 'muted'}>{a.risk_level}</Badge></td>
                                        <td className="cap">{a.agent_id}</td>
                                        <td className="clip" title={a.summary}>{a.summary}</td>
                                        <td>{a.decided_by ? `${a.decided_by}${a.decided_channel ? ` (${a.decided_channel})` : ''}` : '—'}</td>
                                        <td className="nowrap">{fmtDateTime(a.decided_at ?? a.expires_at)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>
            )}

            <ConfirmDialog
                open={dialog !== null}
                title={dialog?.action === 'confirm' ? `Confirmar ${dialog.approval.code}` : `Cancelar ${dialog?.approval.code ?? ''}`}
                body={dialog && (
                    <>
                        <p>{dialog.approval.summary}</p>
                        <p className="muted">
                            {dialog.action === 'confirm'
                                ? 'La acción se ejecuta ahora y se avisa al War Room de WhatsApp.'
                                : 'La solicitud se descarta sin ejecutar y se avisa al War Room de WhatsApp.'}
                        </p>
                        {vetoDialog && (
                            // El diálogo se cierra con cualquier clic que burbujee: la casilla no debe propagarlo.
                            <div className="verdict is-veto" onClick={(e) => e.stopPropagation()}>
                                <span>Cerverus <Badge tone="down">VETO</Badge></span>
                                <p>{dialog.approval.security_review?.notes || 'Sin notas.'}</p>
                                <label className="check">
                                    <input type="checkbox" checked={override} disabled={busy} onChange={(e) => setOverride(e.target.checked)} />
                                    <span>Leí el dictamen y autorizo anular el veto de Cerverus.</span>
                                </label>
                            </div>
                        )}
                    </>
                )}
                confirmLabel={dialog?.action === 'cancel' ? 'Cancelar solicitud' : vetoDialog ? 'Anular veto y ejecutar' : 'Confirmar y ejecutar'}
                tone={dialog?.action === 'cancel' || vetoDialog ? 'danger' : 'primary'}
                busy={busy}
                confirmDisabled={vetoDialog && !override}
                onConfirm={() => void decide()}
                onClose={() => { if (!busy) setDialog(null); }}
            />
        </>
    );
}
