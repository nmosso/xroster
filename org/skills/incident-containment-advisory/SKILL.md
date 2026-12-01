---
id: incident-containment-advisory
name: "Asesoría de contención de incidentes"
owners: [cerverus]
max_risk: LOW
description: "Recomendar medidas de contención ante incidentes de seguridad sin ejecutarlas"
---
# Asesoría de contención de incidentes (`incident-containment-advisory`)

## Procedimiento
1. Clasificar el incidente (intrusión, fuga de credenciales, violación L2).
2. Recomendar contención por `work_order` a `tank` / `skipper` (sujeta al Risk Gate).
3. Escalar P0 inmediato con `whatsapp.escalate_p0_security` vía `jarvis`.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
