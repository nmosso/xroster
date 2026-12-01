---
id: model-efficiency-audit
name: "Auditoría de eficiencia de modelos"
owners: [axelrod]
max_risk: LOW
description: "Evaluar relación costo/calidad de modelos y proponer reasignaciones del 24% flexible"
---
# Auditoría de eficiencia de modelos (`model-efficiency-audit`)

## Procedimiento
1. Agrupar consumo por funcionario, proveedor y modelo.
2. Detectar tareas que podrían resolverse en código determinista o con un modelo más liviano.
3. Proponer reasignaciones con `quota.propose_rebalance` (no se aplican sin aprobación).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
