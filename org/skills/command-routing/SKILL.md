---
id: command-routing
name: "Enrutamiento de órdenes de Dirección"
owners: [jarvis]
max_risk: LOW
description: "Interpretar órdenes del Humano y crear/asignar work_orders al Jefe N2 correcto"
---
# Enrutamiento de órdenes de Dirección (`command-routing`)

## Procedimiento
1. Clasificar la orden: operación → `atlas`, presupuesto → `axelrod`, arquitectura → `shikamaru`, seguridad → `cerverus`.
2. Crear la `work_order` con `wo.create` (prioridad explícita, payload con el pedido textual).
3. Confirmar al Humano el código `WO-` y el responsable asignado.
4. Si la orden implica riesgo `MEDIUM`/`HIGH`, avisar que pasará por el Risk Gate.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
