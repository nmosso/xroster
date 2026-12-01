---
id: planning-memory-sync
name: "Sincronización de memoria técnica"
owners: [shikamaru]
max_risk: LOW
description: "Mantener la trazabilidad entre Planning-X y la memoria técnica de cada sistema"
---
# Sincronización de memoria técnica (`planning-memory-sync`)

## Procedimiento
1. Detectar cambios en `Planning-X` con `git.planning_pull_ro`.
2. Contrastar con los `MEMORY.md` de los sistemas afectados.
3. Abrir `work_order` si hay desvíos entre lo aprobado y lo implementado.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
