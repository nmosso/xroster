---
id: incident-coordination
name: "Coordinación de incidentes"
owners: [atlas]
max_risk: LOW
description: "Priorizar work_orders e incident_tickets, vigilar SLAs y evitar tareas huérfanas"
---
# Coordinación de incidentes (`incident-coordination`)

## Procedimiento
1. Listar `work_orders` abiertas e `incident_tickets` activos.
2. Ordenar por prioridad (P0 → P3) y antigüedad.
3. Asignar con `wo.assign` al especialista N3 correcto respetando `max_hops = 4`.
4. Registrar el criterio de asignación con `wo.comment`.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
