---
id: flapping-correlation
name: "Correlación de flapping"
owners: [sentinel]
max_risk: LOW
description: "Detectar caídas repetitivas o degradaciones sostenidas y consolidarlas"
---
# Correlación de flapping (`flapping-correlation`)

## Procedimiento
1. Agrupar transiciones ok/degraded/down por componente y tenant.
2. Detectar más de 3 transiciones en 30 min o degradación sostenida.
3. Consolidar en una sola `work_order` (sin tormenta de alertas).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
