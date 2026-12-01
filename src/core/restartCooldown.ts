// Anti-loop de reinicios de canal (REQ-2026-021 RF-06): 15 min por (position, channelid), persistido en system_flags (0 tablas nuevas).
import type { RosterStore } from '../db/store';
import { assertPosition } from '../tools/ssh';

export const RESTART_COOLDOWN_MS = 15 * 60_000;

export class CooldownActiveError extends Error {
    constructor(readonly position: string, readonly channelid: number, readonly remainingMs: number) {
        super(`Cooldown activo para el canal ${channelid} en ${position}: quedan ${Math.ceil(remainingMs / 60_000)} min. No se reinició nada.`);
        this.name = 'CooldownActiveError';
    }
}

export class RestartInProgressError extends Error {
    constructor(position: string, channelid: number) {
        super(`Ya hay un reinicio en curso del canal ${channelid} en ${position}. No se reinició nada.`);
        this.name = 'RestartInProgressError';
    }
}

export interface CooldownClaim {
    /** Devuelve la ventana a su estado previo: solo cuando consta que el reinicio NO se ejecutó. */
    rollback(): Promise<void>;
}

export interface RestartCooldownOptions {
    store: Pick<RosterStore, 'getFlag' | 'setFlag' | 'deleteFlag'>;
    clock?: () => Date;
}

export class RestartCooldown {
    private readonly clock: () => Date;
    /** Serializa lectura+escritura de la marca dentro del proceso (xRoster es instancia única). */
    private readonly claiming = new Set<string>();

    constructor(private readonly o: RestartCooldownOptions) {
        this.clock = o.clock ?? (() => new Date());
    }

    async remainingMs(position: string, channelid: number): Promise<number> {
        return this.remaining(await this.o.store.getFlag(flagKey(position, channelid)));
    }

    /** Reclama la ventana ANTES del reinicio: un resultado incierto (timeout) también consume cooldown. */
    async acquire(position: string, channelid: number, opts: { override?: boolean } = {}): Promise<CooldownClaim> {
        const key = flagKey(position, channelid);
        if (this.claiming.has(key)) throw new RestartInProgressError(position, channelid);
        this.claiming.add(key);
        try {
            const previous = await this.o.store.getFlag(key);
            const remaining = this.remaining(previous);
            if (remaining > 0 && opts.override !== true) throw new CooldownActiveError(position, channelid, remaining);
            const mark = this.clock().toISOString();
            await this.o.store.setFlag(key, mark);
            return {
                rollback: async () => {
                    if ((await this.o.store.getFlag(key)) !== mark) return;
                    if (previous === null) await this.o.store.deleteFlag(key);
                    else await this.o.store.setFlag(key, previous);
                }
            };
        } finally {
            this.claiming.delete(key);
        }
    }

    private remaining(mark: string | null): number {
        if (mark === null) return 0;
        const at = Date.parse(mark);
        if (Number.isNaN(at)) return RESTART_COOLDOWN_MS; // marca ilegible: fail-closed
        return Math.min(RESTART_COOLDOWN_MS, Math.max(0, at + RESTART_COOLDOWN_MS - this.clock().getTime()));
    }
}

function flagKey(position: string, channelid: number): string {
    return `xmanager_restart:${assertPosition(position)}:${channelid}`;
}
