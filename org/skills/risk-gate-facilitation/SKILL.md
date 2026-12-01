---
id: risk-gate-facilitation
name: "Facilitación del Gate de Riesgo"
owners: [jarvis]
max_risk: LOW
description: "Formatear ficha de riesgo (MEDIUM/HIGH) y gestionar confirmación/cancelación"
---
# Facilitación del Gate de Riesgo (`risk-gate-facilitation`)

## Procedimiento
1. Leer la `risk_approval` pendiente (`approval.status`) con sus 5 dimensiones.
2. En `HIGH`, verificar que exista dictamen de `cerverus`; si no existe, no presentarla todavía.
3. Presentar con `approval.present`: acción, impacto, reversibilidad, exposición, seguridad, presupuesto y TTL (5 min).
4. Solo el Humano confirma o cancela; nunca auto-aprobar.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
