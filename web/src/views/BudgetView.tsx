import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errorText } from '../api';
import type { BudgetAlert, BudgetPolicyInput, BudgetResponse, BudgetWindowId, BudgetWindowStatus, ProviderBudget, ThresholdCode } from '../types';
import { fmtCompact, fmtDateTime, fmtInt, fmtPct, providerLabel, useInterval } from '../format';
import { Badge, Banner, Empty, PageHeader } from '../components/ui';

const WINDOWS: BudgetWindowId[] = ['5h', '24h'];
const THRESHOLD: Record<ThresholdCode, { label: string; tone: 'info' | 'warn' | 'down'; channel: string }> = {
    WARNING_60: { label: 'Aviso temprano', tone: 'info', channel: 'Solo panel' },
    RISK_ALERT_75: { label: 'Riesgo de agotamiento', tone: 'warn', channel: 'Panel y War Room' },
    CONTENTION_80: { label: 'Modo Contención', tone: 'down', channel: 'Panel y War Room' }
};

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number, max: number): number => Math.max(0, Math.min(max, n));
const share = (part: number, total: number): number => (total > 0 ? round2((part / total) * 100) : 0);

interface Tier {
    id: 'base' | 'flexible' | 'reserve';
    label: string;
    size: number;
    used: number;
}

/** Los 3 tramos de una ventana, en puntos porcentuales del límite de tokens. */
function tiers(w: BudgetWindowStatus, reservePct: number): Tier[] {
    const reserveUsed = share(w.emergency_tokens, w.limit_tokens);
    return [
        {
            id: 'base', label: 'Base', size: round2(w.by_agent.reduce((acc, a) => acc + a.base_pct, 0)),
            used: round2(w.by_agent.reduce((acc, a) => acc + (a.usage_pct - a.over_base_pct), 0))
        },
        // El consumo de emergencia de un funcionario ya excedido también cuenta como excedente: no se muestra dos veces.
        { id: 'flexible', label: 'Flexible', size: w.flexible_pct, used: round2(clamp(w.flexible_used_pct - reserveUsed, 100)) },
        { id: 'reserve', label: 'Reserva', size: reservePct, used: reserveUsed }
    ];
}

function TierBar({ provider, w, reservePct }: { provider: string; w: BudgetWindowStatus; reservePct: number }) {
    const parts = tiers(w, reservePct);
    return (
        <div className="tier-block">
            <div className="panel-head">
                <h3>Ventana {w.window}</h3>
                <span>
                    <strong>{fmtPct(w.usage_pct)}</strong>
                    <span className="muted"> · {fmtCompact(w.used_tokens)} de {fmtCompact(w.limit_tokens)} tokens</span>
                    {w.contention && <> <Badge tone="down">Contención</Badge></>}
                </span>
            </div>
            <div className={`tier-bar tier-${provider}`}>
                {parts.filter((t) => t.size > 0).map((t) => (
                    <div key={t.id} className={`tier tier-seg-${t.id}`} style={{ flexGrow: t.size }} tabIndex={0} role="img"
                        aria-label={`${t.label}: ${fmtPct(t.used)} usado de ${fmtPct(t.size)}`}
                        title={`${t.label}: ${fmtPct(t.used)} usado de ${fmtPct(t.size)} del límite`}>
                        <span className="tier-fill" style={{ width: `${clamp((t.used / t.size) * 100, 100)}%` }} />
                    </div>
                ))}
            </div>
            <dl className="tier-legend">
                {parts.map((t) => (
                    <div key={t.id}>
                        <dt><i className={`tier-key tier-${provider} tier-seg-${t.id}`} aria-hidden="true" />{t.label} {fmtPct(t.size)}</dt>
                        <dd className={t.size > 0 && t.used >= t.size ? 'warn-text' : ''}>{fmtPct(t.used)} usado</dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}

function AgentTable({ w }: { w: BudgetWindowStatus }) {
    const known = w.by_agent.reduce((acc, a) => acc + a.tokens, 0);
    const foreign = Math.max(0, w.used_tokens - known);
    const scale = Math.max(1, ...w.by_agent.map((a) => Math.max(a.usage_pct, a.base_pct)));
    return (
        <div className="table-wrap">
            <table>
                <thead><tr><th>Funcionario</th><th className="num">Tokens</th><th className="num">Consumo</th><th className="num">Cuota base</th><th>Consumo vs cuota</th></tr></thead>
                <tbody>
                    {[...w.by_agent].sort((a, b) => b.tokens - a.tokens).map((a) => (
                        <tr key={a.agent_id}>
                            <td className="cap">{a.agent_id}</td>
                            <td className="num">{fmtInt(a.tokens)}</td>
                            <td className="num">{fmtPct(a.usage_pct)}</td>
                            <td className="num">{fmtPct(a.base_pct)}</td>
                            <td>
                                <div className="agent-meter" title={`${fmtPct(a.usage_pct)} consumido de ${fmtPct(a.base_pct)} de base`}>
                                    <span className={a.over_base_pct > 0 ? 'over' : ''} style={{ width: `${clamp((a.usage_pct / scale) * 100, 100)}%` }} />
                                    <i style={{ left: `${clamp((a.base_pct / scale) * 100, 100)}%` }} aria-hidden="true" />
                                </div>
                                {a.over_base_pct > 0 && <small className="warn-text">+{fmtPct(a.over_base_pct)} sobre la base</small>}
                            </td>
                        </tr>
                    ))}
                    {foreign > 0 && (
                        <tr>
                            <td className="muted">Fuera del organigrama</td>
                            <td className="num">{fmtInt(foreign)}</td>
                            <td className="num">{fmtPct(share(foreign, w.limit_tokens))}</td>
                            <td className="num">—</td>
                            <td className="muted">Cuenta contra el fondo flexible</td>
                        </tr>
                    )}
                </tbody>
            </table>
        </div>
    );
}

const parseTokens = (raw: string): number | null => {
    // Solo dígitos o miles bien agrupados (2.000.000): "1.5" es inválido, no 15.
    if (!/^(\d+|\d{1,3}(\.\d{3})+)$/.test(raw.trim())) return null;
    const n = Number(raw.trim().replace(/\./g, ''));
    return n > 0 && Number.isSafeInteger(n) ? n : null;
};
const parseReserve = (raw: string): number | null => {
    const t = raw.trim().replace(',', '.');
    return /^\d{1,2}(\.\d{1,2})?$/.test(t) ? Number(t) : null;
};

function PolicyEditor({ p, defaultReserve, busy, onSave }: {
    p: ProviderBudget; defaultReserve: number; busy: boolean; onSave: (input: BudgetPolicyInput) => void;
}) {
    const [w5, setW5] = useState(p.policy ? String(p.policy.window_5h_token_limit) : '');
    const [w24, setW24] = useState(p.policy ? String(p.policy.window_24h_token_limit) : '');
    const [reserve, setReserve] = useState(String(p.policy?.emergency_reserve_pct ?? defaultReserve));
    const n5 = parseTokens(w5);
    const n24 = parseTokens(w24);
    const r = parseReserve(reserve);
    const problem = n5 === null || n24 === null ? 'Ingresá ambos límites como enteros mayores a 0.'
        : n24 < n5 ? 'El límite de 24 h no puede ser menor al de 5 h.'
            : r === null || r < defaultReserve ? `La reserva no puede bajar de ${fmtPct(defaultReserve)}.` : null;
    const dirty = !p.policy || n5 !== p.policy.window_5h_token_limit || n24 !== p.policy.window_24h_token_limit || r !== p.policy.emergency_reserve_pct;

    function submit(e: FormEvent) {
        e.preventDefault();
        if (problem || !dirty || n5 === null || n24 === null || r === null) return;
        onSave({ provider: p.provider, window_5h_token_limit: n5, window_24h_token_limit: n24, emergency_reserve_pct: r });
    }

    return (
        <form className="policy-editor" onSubmit={submit}>
            <h3>{p.policy ? `Política de ${providerLabel(p.provider)}` : `Crear política de ${providerLabel(p.provider)}`}</h3>
            <div className="policy-fields">
                <label><span>Límite 5 h (tokens)</span><input inputMode="numeric" value={w5} disabled={busy} maxLength={20} onChange={(e) => setW5(e.target.value)} /></label>
                <label><span>Límite 24 h (tokens)</span><input inputMode="numeric" value={w24} disabled={busy} maxLength={20} onChange={(e) => setW24(e.target.value)} /></label>
                <label><span>Reserva %</span><input inputMode="decimal" value={reserve} disabled={busy} maxLength={5} onChange={(e) => setReserve(e.target.value)} /></label>
                <button type="submit" className="btn primary small" disabled={busy || !dirty || problem !== null}>{p.policy ? 'Guardar política' : 'Crear política'}</button>
            </div>
            <p className={problem && dirty ? 'warn-text' : 'muted'}>
                {problem && dirty ? problem
                    : p.policy ? `Umbrales: aviso ${fmtPct(p.policy.warn_pct)} · alerta ${fmtPct(p.policy.alert_pct)} · contención ${fmtPct(p.policy.contention_pct)} · editada ${fmtDateTime(p.policy.updated_at)}`
                        : 'Al crearla, el proveedor deja de operar en modo fail-closed.'}
            </p>
        </form>
    );
}

function ProviderPanel({ p, window, defaultReserve, busy, onSave }: {
    p: ProviderBudget; window: BudgetWindowId; defaultReserve: number; busy: boolean; onSave: (input: BudgetPolicyInput) => void;
}) {
    const selected = p.windows.find((w) => w.window === window);
    return (
        <section className="panel" aria-label={`Presupuesto ${providerLabel(p.provider)}`}>
            <div className="panel-head">
                <h2>{providerLabel(p.provider)}</h2>
                {p.fail_closed ? <Badge tone="warn">Sin política · fail-closed</Badge>
                    : p.contention_mode ? <Badge tone="down">Modo Contención</Badge>
                        : <Badge tone="ok">Operación normal</Badge>}
            </div>
            {p.contention_mode && (
                <Banner tone="error">Pool operativo agotado: solo P0 o un comando explícito de Dirección pueden usar la reserva.</Banner>
            )}
            {p.fail_closed || !p.policy ? (
                <Empty>No hay límites cargados para {providerLabel(p.provider)}: solo se permiten tareas P0 u órdenes explícitas de Dirección.</Empty>
            ) : (
                <>
                    <div className="two-col">
                        {p.windows.map((w) => <TierBar key={w.window} provider={p.provider} w={w} reservePct={p.policy!.emergency_reserve_pct} />)}
                    </div>
                    {selected && (
                        <>
                            <h3>Consumo por funcionario · {selected.window}</h3>
                            <AgentTable w={selected} />
                        </>
                    )}
                </>
            )}
            <PolicyEditor key={p.policy?.updated_at ?? 'new'} p={p} defaultReserve={defaultReserve} busy={busy} onSave={onSave} />
        </section>
    );
}

function alertWindow(a: BudgetAlert): string {
    const w = a.details['window'];
    return typeof w === 'string' ? w : a.window_key.split(':')[0] ?? '—';
}

export function BudgetView() {
    const [data, setData] = useState<BudgetResponse | null>(null);
    const [window, setWindow] = useState<BudgetWindowId>('5h');
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            setData(await api.budget());
        } catch (err) {
            setError(errorText(err));
        }
    }, []);

    useEffect(() => { void load(); }, [load]);
    useInterval(() => { void load(); }, 30_000);

    async function save(input: BudgetPolicyInput) {
        setBusy(true);
        setError(null);
        try {
            await api.setBudgetPolicy(input);
            setNotice(`Política de ${providerLabel(input.provider)} guardada.`);
        } catch (err) {
            setNotice(null);
            setError(errorText(err));
        } finally {
            await load();
            setBusy(false);
        }
    }

    const s = data?.scheme;
    return (
        <>
            <PageHeader title="Presupuesto 56/24/20"
                subtitle={s ? `Vigente: ${fmtPct(s.base_total_pct)} base · ${fmtPct(s.flexible_pct)} flexible · ${fmtPct(s.emergency_reserve_pct)} reserva · corte ${fmtDateTime(data.generated_at)}` : 'Base por funcionario, fondo flexible y reserva intangible'}>
                <div className="segmented" role="group" aria-label="Ventana del detalle por funcionario">
                    {WINDOWS.map((w) => <button key={w} type="button" aria-pressed={window === w} onClick={() => setWindow(w)}>Detalle {w}</button>)}
                </div>
            </PageHeader>
            {error && <Banner tone="error" onClose={() => setError(null)}>{error}</Banner>}
            {notice && <Banner tone="ok" onClose={() => setNotice(null)}>{notice}</Banner>}
            {!data && !error && <p className="muted">Cargando presupuesto…</p>}

            {data && (
                <>
                    {data.providers.map((p) => (
                        <ProviderPanel key={p.provider} p={p} window={window} defaultReserve={data.scheme.emergency_reserve_pct} busy={busy} onSave={(i) => void save(i)} />
                    ))}
                    <section className="panel">
                        <h2>Alertas recientes de Axelrod</h2>
                        {data.recent_alerts.length === 0 ? <Empty>Ningún umbral cruzado todavía.</Empty> : (
                            <div className="table-wrap">
                                <table>
                                    <thead><tr><th>Fecha</th><th>Umbral</th><th>Proveedor</th><th>Ventana</th><th className="num">Uso</th><th>Canal</th></tr></thead>
                                    <tbody>
                                        {data.recent_alerts.map((a) => {
                                            const t = THRESHOLD[a.threshold_code];
                                            return (
                                                <tr key={a.id}>
                                                    <td className="nowrap">{fmtDateTime(a.created_at)}</td>
                                                    <td><Badge tone={t?.tone ?? 'muted'}>{t?.label ?? a.threshold_code}</Badge></td>
                                                    <td>{providerLabel(a.provider)}</td>
                                                    <td>{alertWindow(a)}</td>
                                                    <td className="num">{fmtPct(a.usage_pct)}</td>
                                                    <td className="muted">{t?.channel ?? '—'}</td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                </>
            )}
        </>
    );
}
