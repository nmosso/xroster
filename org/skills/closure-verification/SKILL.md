---
id: closure-verification
name: "Verificación de cierre"
owners: [atlas]
max_risk: LOW
description: "Auditar que toda tarea cerrada tenga evidencia de verificación (Cero Pendientes)"
---
# Verificación de cierre (`closure-verification`)

## Procedimiento
1. Revisar cada `work_order` en `done`: debe tener `result` con evidencia verificable.
2. Cada `cancelled` debe tener motivo explícito.
3. Reabrir (comentario + nueva orden) si falta evidencia.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
