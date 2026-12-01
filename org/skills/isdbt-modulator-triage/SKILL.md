---
id: isdbt-modulator-triage
name: "Triage de moduladores ISDB-T"
owners: [tank]
max_risk: LOW
description: "Evaluar telemetría de moduladores ISDB-T y aislar la causa de la degradación"
---
# Triage de moduladores ISDB-T (`isdbt-modulator-triage`)

## Procedimiento
1. Leer estado y alarmas con `xdevices.read_status`.
2. Comparar con la línea base del canal (bitrate, MER, temperatura).
3. Documentar hallazgos; cualquier ajuste es `MEDIUM` y requiere Risk Gate.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
