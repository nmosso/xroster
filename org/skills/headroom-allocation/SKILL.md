---
id: headroom-allocation
name: "Asignación de capacidad ociosa"
owners: [axelrod]
max_risk: LOW
description: "Detectar cuota ociosa segura y habilitar tareas P2/P3 de shikamaru"
---
# Asignación de capacidad ociosa (`headroom-allocation`)

## Procedimiento
1. Verificar consumo global menor al 40% cerca del reset de ventana.
2. Confirmar que la reserva del 20% queda intacta.
3. Notificar a `shikamaru` mediante `work_order` P3 con la ventana disponible.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
