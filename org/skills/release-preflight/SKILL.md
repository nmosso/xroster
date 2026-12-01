---
id: release-preflight
name: "Preflight de release"
owners: [skipper]
max_risk: LOW
description: "Verificar tests, migraciones, dependencias y plan de rollback previo al deploy"
---
# Preflight de release (`release-preflight`)

## Procedimiento
1. Verificar rama y commits con `git.status_ro`.
2. Correr `deploy.preflight_check` (tests, migraciones pendientes, dependencias).
3. Redactar plan de release + plan de rollback.
4. Solicitar dictamen a `cerverus` antes de pedir aprobación HIGH.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
