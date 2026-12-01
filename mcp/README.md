# `mcp-xroster` — Servidor MCP de `xRoster` / `Skipper`

Servidor MCP liviano (sin dependencias externas, JSON-RPC 2.0 sobre `stdio`) que conecta Antigravity o Claude Code directamente con la API M2M (`/api/m2m/v1/*`) de `xRoster`.

## 1. Compilación

```bash
cd xRoster
npm run build:mcp
```

Genera `dist-mcp/cli.js`.

## 2. Variables de Entorno

| Variable | Descripción | Ejemplo |
| :--- | :--- | :--- |
| `XROSTER_API_URL` | URL base de `xRoster` | `https://roster.xisrv.xyz` o `http://100.64.0.14:3900` |
| `XROSTER_M2M_TOKEN` | Token M2M configurado en `../.env.roster` | `hex-64-chars` |
| `XROSTER_MCP_TIMEOUT_MS` | Timeout HTTP opcional (default `15000`) | `15000` |

## 3. Registro en Antigravity / Claude Code (`mcp_config.json`)

```json
{
  "mcpServers": {
    "xroster": {
      "command": "node",
      "args": ["d:/Projects/DEV/xIPTV/xRoster/dist-mcp/cli.js"],
      "env": {
        "XROSTER_API_URL": "https://roster.xisrv.xyz",
        "XROSTER_M2M_TOKEN": "<TOKEN_M2M>"
      }
    }
  }
}
```

## 4. Tools Disponibles (Ola 1 — Skipper & Releases)

- `roster_health` — Estado de `xRoster`, `dry_run` de Skipper y ping a Semaphore.
- `skipper_catalog` — Catálogo declarativo (`org/release_catalog.yaml`) y templates faltantes.
- `skipper_plan_release` — Dry-plan multi-etapa (`test`, `long_test`, `production`) sin crear orden.
- `skipper_create_release` — Crea `work_order` multi-etapa y ejecuta preflight + `Cerverus` + `RiskGate HIGH` (`RK-xxxx`) al instante.
- `roster_work_order_status` — Estado, `step_results` y timeline completo de una `WO-xxxx` (o listado).
- `roster_list_pending_approvals` — Solicitudes `RK-xxxx` pendientes con dictamen de `Cerverus`.
- `roster_decide_approval` — Aprueba o rechaza `RK-xxxx` (solo tras confirmación humana explícita).
