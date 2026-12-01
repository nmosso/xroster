import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errorText } from '../api';
import type { OrgResponse, OrgRole, OrgRoutine, OrgSkill, StaffBudgetPatch, StaffProfile, StaffStatus } from '../types';
import { fmtDateTime, fmtPct, providerLabel, useInterval } from '../format';
import { Badge, Banner, Empty, PageHeader } from '../components/ui';

const LEVELS: { level: OrgRole['level']; title: string; hint: string }[] = [
    { level: 1, title: 'N1 · Gerencia', hint: 'Enlace con Dirección' },
    { level: 2, title: 'N2 · Jefaturas y contraloría', hint: 'Planifican, controlan y auditan' },
    { level: 3, title: 'N3 · Especialistas', hint: 'Operan la infraestructura' }
];
const STATUS_LABEL: Record<StaffStatus, string> = { active: 'Activo', paused: 'Pausado', throttled: 'Limitado' };
const STATUS_TONE: Record<StaffStatus, 'ok' | 'warn' | 'muted'> = { active: 'ok', paused: 'muted', throttled: 'warn' };
const DAY_LABEL: Record<string, string> = { mon: 'lun', tue: 'mar', wed: 'mié', thu: 'jue', fri: 'vie', sat: 'sáb', sun: 'dom' };

const round2 = (n: number): number => Math.round(n * 100) / 100;

function schedule(r: OrgRoutine): string {
    if (r.trigger === 'on_demand') return 'a pedido';
    if (r.trigger === 'interval') {
        const min = Math.round((r.every_ms ?? 0) / 60_000);
        return min >= 60 && min % 60 === 0 ? `cada ${min / 60} h` : `cada ${min} min`;
    }
    const days = r.days.length > 0 ? ` (${r.days.map((d) => DAY_LABEL[d] ?? d).join(', ')})` : '';
    return `${r.at.join(', ')}${days}`;
}

/** Cuota válida para el backend (0–80 con hasta 2 decimales); null = inválida. */
function parseShare(raw: string): number | null {
    const t = raw.trim().replace(',', '.');
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(t)) return null;
    const n = Number(t);
    return n <= 80 ? n : null;
}

function StaffEditor({ profile, total, cap, busy, onSave }: {
    profile: StaffProfile; total: number; cap: number; busy: boolean; onSave: (patch: StaffBudgetPatch) => void;
}) {
    const [share, setShare] = useState(String(profile.budget_share_pct));
    const [status, setStatus] = useState<StaffStatus>(profile.status);
    const parsed = parseShare(share);
    const shareChanged = parsed !== null && parsed !== profile.budget_share_pct;
    const statusChanged = status !== profile.status;
    const projected = parsed === null ? total : round2(total - profile.budget_share_pct + parsed);
    const exceeds = shareChanged && projected > cap;
    const dirty = shareChanged || statusChanged;

    function submit(e: FormEvent) {
        e.preventDefault();
        if (parsed === null || exceeds || !dirty) return;
        onSave({
            ...(shareChanged ? { budget_share_pct: parsed } : {}),
            ...(statusChanged && status !== 'throttled' ? { status } : {})
        });
    }

    return (
        <form className="staff-editor" onSubmit={submit}>
            <label>
                <span>Cuota base %</span>
                <input inputMode="decimal" value={share} maxLength={5} disabled={busy} aria-invalid={parsed === null || exceeds}
                    onChange={(e) => setShare(e.target.value)} />
            </label>
            <label>
                <span>Estado</span>
                <select value={status} disabled={busy} onChange={(e) => setStatus(e.target.value as StaffStatus)}>
                    <option value="active">Activo</option>
                    <option value="paused">Pausado</option>
                    {profile.status === 'throttled' && <option value="throttled">Limitado</option>}
                </select>
            </label>
            <button type="submit" className="btn primary small" disabled={busy || !dirty || parsed === null || exceeds}>Guardar</button>
            <p className={`staff-sum ${parsed === null || exceeds ? 'down-text' : 'muted'}`} aria-live="polite">
                {parsed === null ? 'Ingresá un valor entre 0 y 80, con hasta 2 decimales.'
                    : exceeds ? `La suma llegaría a ${fmtPct(projected)} y el techo es ${fmtPct(cap)}.`
                        : shareChanged ? `Suma resultante: ${fmtPct(projected)} de ${fmtPct(cap)}.`
                            : `Suma actual: ${fmtPct(total)} de ${fmtPct(cap)}.`}
            </p>
        </form>
    );
}

function StaffCard({ role, profile, skills, total, cap, busy, onSave }: {
    role: OrgRole; profile: StaffProfile | undefined; skills: Map<string, OrgSkill>; total: number; cap: number; busy: boolean;
    onSave: (agentId: string, patch: StaffBudgetPatch) => void;
}) {
    return (
        <article className={`staff-card ${profile?.status === 'paused' ? 'is-off' : ''}`}>
            <header>
                <span className="avatar" aria-hidden="true">{role.display_name.slice(0, 2)}</span>
                <div>
                    <h3>{role.display_name}</h3>
                    <span className="muted">{role.title}</span>
                </div>
                {profile && <Badge tone={STATUS_TONE[profile.status]}>{STATUS_LABEL[profile.status]}</Badge>}
            </header>
            <dl className="approval-meta">
                <div><dt>Reporta a</dt><dd className="cap">{role.reports_to === 'human' ? 'Dirección' : role.reports_to}</dd></div>
                <div><dt>Proveedor</dt><dd>{providerLabel(role.preferred_provider)}</dd></div>
                <div><dt>Delega en</dt><dd className="cap">{role.can_delegate_to.join(', ') || '—'}</dd></div>
                <div><dt>Perfil actualizado</dt><dd>{fmtDateTime(profile?.updated_at ?? null)}</dd></div>
            </dl>
            <details>
                <summary>Skills ({role.skills.length})</summary>
                {role.skills.length === 0 ? <p className="muted">Sin skills asignadas.</p> : (
                    <ul className="tag-list">
                        {role.skills.map((id) => <li key={id} title={skills.get(id)?.description ?? id}>{skills.get(id)?.name ?? id}</li>)}
                    </ul>
                )}
            </details>
            <details>
                <summary>Rutinas ({role.routines.length})</summary>
                {role.routines.length === 0 ? <p className="muted">Sin rutinas declaradas.</p> : (
                    <ul className="routine-list">
                        {role.routines.map((r) => (
                            <li key={r.id} title={r.precheck}>
                                <code>{r.id}</code>
                                <span className="muted">{schedule(r)} · {r.priority}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </details>
            {profile ? (
                <StaffEditor key={`${profile.budget_share_pct}:${profile.status}`} profile={profile} total={total} cap={cap} busy={busy}
                    onSave={(patch) => onSave(role.id, patch)} />
            ) : <p className="muted">Perfil sin sincronizar: se crea al arrancar xRoster.</p>}
        </article>
    );
}

export function OrgView() {
    const [data, setData] = useState<OrgResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            setData(await api.org());
        } catch (err) {
            setError(errorText(err));
        }
    }, []);

    useEffect(() => { void load(); }, [load]);
    useInterval(() => { void load(); }, 60_000);

    async function save(agentId: string, patch: StaffBudgetPatch) {
        setBusy(true);
        setError(null);
        try {
            const r = await api.setStaffBudget(agentId, patch);
            setNotice(`${r.staff?.display_name ?? agentId} actualizado. Suma de cuotas: ${fmtPct(r.total_share_pct)} de ${fmtPct(r.cap_pct)}.`);
        } catch (err) {
            setNotice(null);
            setError(errorText(err));
        } finally {
            await load();
            setBusy(false);
        }
    }

    const profiles = new Map((data?.staff_profiles ?? []).map((p) => [p.agent_id, p]));
    const skills = new Map((data?.skills ?? []).map((s) => [s.id, s]));
    const total = round2((data?.staff_profiles ?? []).reduce((acc, p) => acc + p.budget_share_pct, 0));
    const cap = data?.share_cap_pct ?? 80;

    return (
        <>
            <PageHeader title="Organización" subtitle="Funcionarios digitales por nivel, con su cuota base y sus rutinas" />
            {error && <Banner tone="error" onClose={() => setError(null)}>{error}</Banner>}
            {notice && <Banner tone="ok" onClose={() => setNotice(null)}>{notice}</Banner>}
            {!data && !error && <p className="muted">Cargando organigrama…</p>}

            {data && (
                <>
                    <section className="panel" aria-label="Suma de cuotas base">
                        <div className="panel-head">
                            <h2>Suma de cuotas base</h2>
                            <span><strong>{fmtPct(total)}</strong> <span className="muted">de {fmtPct(cap)}</span></span>
                        </div>
                        <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={cap} aria-valuenow={total} aria-label="Suma de cuotas base">
                            <span className={total > cap ? 'over' : ''} style={{ width: `${Math.min(100, (total / cap) * 100)}%` }} />
                        </div>
                        <p className="muted">Lo que no se asigna como base ({fmtPct(round2(Math.max(0, cap - total)))}) queda en el fondo flexible común.</p>
                    </section>

                    {data.org_chart.roles.length === 0 && <Empty>El organigrama no declara funcionarios.</Empty>}
                    <div className="org-chart">
                        {LEVELS.map(({ level, title, hint }) => {
                            const roles = data.org_chart.roles.filter((r) => r.level === level);
                            if (roles.length === 0) return null;
                            return (
                                <section key={level} className="org-level" aria-label={title}>
                                    <div className="org-level-head"><h2>{title}</h2><span className="muted">{hint} · {roles.length}</span></div>
                                    <div className="staff-grid">
                                        {roles.map((role) => (
                                            <StaffCard key={role.id} role={role} profile={profiles.get(role.id)} skills={skills} total={total} cap={cap} busy={busy}
                                                onSave={(id, patch) => void save(id, patch)} />
                                        ))}
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                </>
            )}
        </>
    );
}
