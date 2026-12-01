---
id: sdd-spec-review
name: "Revisión de specs SDD"
owners: [shikamaru]
max_risk: LOW
description: "Revisar specs en Planning-X aplicando Doctrinas Británica, Alemana y Rusa"
---
# Revisión de specs SDD (`sdd-spec-review`)

## Procedimiento
1. Sincronizar con `git.planning_pull_ro`.
2. Leer la spec con `fs.planning_read`.
3. Aplicar los 3 filtros: simplicidad, contratos estrictos y resiliencia/pruebas L1-L3.
4. Registrar observaciones en la `work_order` con `wo.comment`.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
