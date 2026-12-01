---
id: root-cause-architecture
name: "Arquitectura de causa raíz"
owners: [shikamaru]
max_risk: LOW
description: "Analizar incidentes repetitivos y redactar borrador de solución estructural"
---
# Arquitectura de causa raíz (`root-cause-architecture`)

## Procedimiento
1. Reunir evidencia de las `work_orders` relacionadas.
2. Identificar la causa raíz estructural.
3. Redactar borrador en `01_Borradores/`; el push a rama de borradores es `MEDIUM` (L1) y pasa por el Risk Gate.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW` (el push de la rama es L1).
