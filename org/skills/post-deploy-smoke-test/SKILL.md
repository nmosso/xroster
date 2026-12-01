---
id: post-deploy-smoke-test
name: "Smoke test post-deploy"
owners: [skipper]
max_risk: LOW
description: "Validar el servicio inmediatamente después de un despliegue"
---
# Smoke test post-deploy (`post-deploy-smoke-test`)

## Procedimiento
1. Ejecutar `deploy.smoke_test` (salud, endpoints críticos, logs de arranque).
2. Registrar resultados en la `work_order`.
3. Si falla, proponer rollback inmediato.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
