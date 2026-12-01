// Contratos REQ-2026-021 §6 (no es un archivo *.test.ts).
export const XM_KEY = 'xm-test-apikey-0123456789';
/** Se arma por partes para no violar la propia regla de terminología. */
export const FORBIDDEN_TERM = ['as', 'tra'].join('');

type Match = Record<string, unknown>;

export function channel(over: Match = {}): Match {
    return {
        channelid: 124, chnumber: '12.1', name: 'ESPN HD', kind: 'live', active: true, multicast_enabled: true,
        stream_status: { reachable: true, online: false, bitrate_kbps: 0, source_error: 'no_signal_or_zero_bitrate' },
        diagnosis: 'STREAM_DOWN', restartable: true, ...over
    };
}

export const OK_CHANNEL: Match = {
    diagnosis: 'OK', restartable: true, stream_status: { reachable: true, online: true, bitrate_kbps: 4200, source_error: null }
};

export function diagnoseBody(o: { match?: Match; matches?: Match[]; extra?: Match; ird?: Match } = {}) {
    return {
        success: true, timestamp: '2026-12-01T15:30:00.000Z', tenant_client_id: '43',
        ird_summary: { available: true, tuners_total: 6, tuners_locked: 6, degraded_tuners: [], ...o.ird },
        matches: o.matches ?? [channel(o.match)], ...o.extra
    };
}

export function restartBody(over: Match = {}) {
    return { success: true, channelid: 124, name: 'ESPN HD', kind: 'live', action: 'restart_dispatched', timestamp: '2026-12-01T15:31:05.000Z', ...over };
}

export const TICKET = {
    ticket_id: 'tk-812', case_id: 'case-1', tenant_id: 'server43', tenant_tag: '43', tenant_name: 'Frentones', group_name: 'Frentones [43]',
    category: 'TICKET_SOPORTE', summary: 'Cliente reporta ESPN HD congelado / sin señal', created_at: '2026-12-01T15:29:50.000Z'
};
