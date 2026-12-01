// Recepción de tickets de soporte (REQ-2026-021 §6.1): deduplicación atómica por ticket_id y atención asíncrona.
import type { RosterStore } from '../db/store';
import { errorMessage, silentLogger, type Logger } from './logger';
import { neutralize } from './text';
import type { SupportTicket } from './webhook';

export interface SupportTicketIntakeOptions {
    store: Pick<RosterStore, 'claimMessage' | 'completeMessage'>;
    /** Diagnóstico y aviso al War Room; devuelve el texto publicado (auditoría). */
    attend: (ticket: SupportTicket) => Promise<string>;
    clock?: () => Date;
    logger?: Logger;
}

export class SupportTicketIntake {
    private readonly clock: () => Date;
    private readonly logger: Logger;

    constructor(private readonly o: SupportTicketIntakeOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    /** Resuelve apenas el ticket queda reclamado: el diagnóstico nunca demora la respuesta a xBackend. */
    async accept(ticket: SupportTicket): Promise<{ duplicate: boolean }> {
        const messageId = `support-ticket:${ticket.ticket_id}`;
        const claimed = await this.o.store.claimMessage({ message_id: messageId, sender_phone: null, input_text: neutralize(ticket.summary) });
        if (claimed) {
            setImmediate(() => {
                this.process(messageId, ticket).catch((err: unknown) =>
                    this.logger.error('support-ticket: no se pudo auditar', { ticket_id: ticket.ticket_id, error: errorMessage(err) }));
            });
        }
        return { duplicate: !claimed };
    }

    private async process(messageId: string, ticket: SupportTicket): Promise<void> {
        const t0 = this.clock().getTime();
        const metadata = { kind: 'support_ticket', tenant_id: ticket.tenant_id, tenant_tag: ticket.tenant_tag, category: ticket.category };
        const done = (status: 'ok' | 'error', output: string | null, extra: Record<string, unknown> = {}): Promise<void> =>
            this.o.store.completeMessage(messageId, {
                agent_name: 'sentinel', output_text: output, duration_ms: Math.max(0, this.clock().getTime() - t0), status, metadata: { ...metadata, ...extra }
            });
        let output: string;
        try {
            output = await this.o.attend(ticket);
        } catch (err) {
            this.logger.error('support-ticket: atención fallida', { ticket_id: ticket.ticket_id, error: errorMessage(err) });
            await done('error', null, { error: neutralize(errorMessage(err)) });
            return;
        }
        await done('ok', output);
    }
}
