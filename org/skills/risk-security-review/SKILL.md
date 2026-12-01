---
id: risk-security-review
name: "Dictamen de seguridad (L1+)"
owners: [cerverus]
max_risk: LOW
description: "Emitir dictamen de seguridad (PASS / VETO) sobre solicitudes HIGH (L1+)"
---
# Dictamen de seguridad L1+ (`risk-security-review`)

## Procedimiento
1. Leer la `risk_approval` HIGH y su `action_payload`.
2. Evaluar credenciales, puertos, firewall, permisos y superficie expuesta.
3. Emitir veredicto `PASS`, `PASS_WITH_NOTES` o `VETO_REQUIRES_HUMAN_OVERRIDE` con `risk.attach_security_review`.
4. Un veto no bloquea al Humano, pero exige override explícito al confirmar.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW` (el dictamen no ejecuta la acción).
