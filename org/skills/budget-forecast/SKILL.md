---
id: budget-forecast
name: "Proyección de presupuesto"
owners: [axelrod]
max_risk: LOW
description: "Proyectar consumo 5h/24h, calcular burn-rate y disparar alertas 60/75/80%"
---
# Proyección de presupuesto (`budget-forecast`)

## Procedimiento
1. Calcular consumo por proveedor y ventana con `quota.read_ledger` y `quota.read_policies`.
2. Calcular burn-rate y tiempo estimado hasta el 80%.
3. Emitir aviso preventivo al 60% (`quota.emit_warning`).
4. Al 75%, alerta al War Room (`whatsapp.send_budget_alert_75`) con top consumidores.
5. Al 80%, informar Modo Contención (lo aplica `BudgetGuard` en código).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`. La reserva del 20% nunca se libera para tareas no-P0 sin el Humano.
