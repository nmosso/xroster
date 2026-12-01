/** Contrato de forward xBackend -> xRoster (REQ-2026-012 §5.2). */
export interface WebhookPayload {
    message_id: string;
    group_id: string;
    sender_phone: string;
    sender_name?: string;
    from_me: boolean;
    text: string;
    timestamp?: number;
}

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Validación estricta; null => 400 Bad Request. */
export function parseWebhookPayload(body: unknown): WebhookPayload | null {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const b = body as Record<string, unknown>;
    const { message_id, group_id, sender_phone, sender_name, from_me, text, timestamp } = b;
    if (!isNonEmpty(message_id) || !isNonEmpty(group_id) || !isNonEmpty(sender_phone)) return null;
    if (typeof from_me !== 'boolean' || typeof text !== 'string') return null;
    if (sender_name !== undefined && typeof sender_name !== 'string') return null;
    if (timestamp !== undefined && typeof timestamp !== 'number') return null;
    return {
        message_id, group_id, sender_phone,
        ...(sender_name !== undefined ? { sender_name } : {}),
        from_me, text,
        ...(timestamp !== undefined ? { timestamp } : {})
    };
}

/** Contrato xBackend -> xRoster de tickets de soporte (REQ-2026-021 §6.1). */
export interface SupportTicket {
    ticket_id: string;
    case_id: string | null;
    tenant_id: string | null;
    tenant_tag: string | null;
    tenant_name: string | null;
    group_name: string | null;
    category: string | null;
    summary: string;
    created_at: string | null;
}

const MAX_TICKET_ID = 128;
const MAX_TICKET_FIELD = 200;
const MAX_TICKET_SUMMARY = 2000;

class FieldTypeError extends Error {}

/** string/entero → texto acotado; ausente, null o vacío → null; cualquier otro tipo rompe el contrato. */
function optionalText(v: unknown): string | null {
    if (v === undefined || v === null) return null;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
    if (typeof v !== 'string') throw new FieldTypeError();
    return v.trim().slice(0, MAX_TICKET_FIELD) || null;
}

/** Validación estricta; null => 400 Bad Request. */
export function parseSupportTicket(body: unknown): SupportTicket | null {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const b = body as Record<string, unknown>;
    if (typeof b['summary'] !== 'string') return null;
    try {
        const ticket_id = optionalText(b['ticket_id']);
        if (!ticket_id || ticket_id.length > MAX_TICKET_ID) return null;
        return {
            ticket_id, case_id: optionalText(b['case_id']), tenant_id: optionalText(b['tenant_id']), tenant_tag: optionalText(b['tenant_tag']),
            tenant_name: optionalText(b['tenant_name']), group_name: optionalText(b['group_name']), category: optionalText(b['category']),
            summary: b['summary'].slice(0, MAX_TICKET_SUMMARY), created_at: optionalText(b['created_at'])
        };
    } catch (err) {
        if (err instanceof FieldTypeError) return null;
        throw err;
    }
}
