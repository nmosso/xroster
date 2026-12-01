// Punto de entrada stdio para mcp-xroster (REQ-2026-020 RF-05 · T-04).
import { createInterface } from 'node:readline';
import { RosterMcpServer } from './server';

const baseUrl = (process.env['XROSTER_API_URL'] ?? 'http://127.0.0.1:3900').trim();
const token = (process.env['XROSTER_M2M_TOKEN'] ?? '').trim();
const timeoutMs = Number(process.env['XROSTER_MCP_TIMEOUT_MS'] ?? '15000');

const server = new RosterMcpServer({
    baseUrl,
    token,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : 15_000
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
    }
    server.handleMessage(parsed)
        .then((resp) => {
            if (resp !== null) process.stdout.write(`${JSON.stringify(resp)}\n`);
        })
        .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: msg } })}\n`);
        });
});
