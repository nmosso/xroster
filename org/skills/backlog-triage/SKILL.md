---
id: backlog-triage
name: "Triage de backlog"
owners: [atlas]
max_risk: LOW
description: "Clasificar pendientes, detectar bloqueos y escalar a jarvis"
---
# Triage de backlog (`backlog-triage`)

## Procedimiento
1. Detectar `work_orders` en `blocked` o sin movimiento por más de 2 h.
2. Identificar la causa (falta de decisión, de aprobación o de presupuesto).
3. Destrabar internamente si es posible; si requiere decisión gerencial, escalar a `jarvis`.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
