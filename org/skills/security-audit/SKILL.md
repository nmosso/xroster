---
id: security-audit
name: "Auditoría de seguridad"
owners: [cerverus]
max_risk: LOW
description: "Auditar logs 401/429, eventos L2, certificados TLS, /internal/ y permisos BD"
---
# Auditoría de seguridad (`security-audit`)

## Procedimiento
1. Contar 401/429 por origen con `security.check_auth_failures`.
2. Revisar eventos `L2` bloqueados en `agent_audit_log` (`audit.read_logs`).
3. Verificar TLS (`security.check_tls`), cabeceras y `/internal/` = 403 (`security.check_http_headers`).
4. Verificar mínimo privilegio en roles de BD (`security.check_db_privileges_ro`).
5. Hallazgos P1/P2 → `work_order` de remediación; sospecha de intrusión → escalamiento P0.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW` (auditoría de solo lectura).
