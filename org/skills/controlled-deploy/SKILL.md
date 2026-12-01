---
id: controlled-deploy
name: "Despliegue controlado"
owners: [skipper]
max_risk: HIGH
description: "Ejecutar despliegue y smoke tests post-deploy tras aprobación L1+ y visto bueno CISO"
---
# Despliegue controlado (`controlled-deploy`)

## Procedimiento
1. Confirmar `risk_approval` HIGH confirmada por el Humano con dictamen de `cerverus` adjunto.
2. Ejecutar `deploy.execute` con el plan aprobado.
3. Correr `post-deploy-smoke-test` inmediatamente.
4. Ante fallo, `deploy.rollback` (también HIGH, cubierto por el plan aprobado).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `HIGH` (L1+): dictamen de `cerverus` + confirmación humana obligatorios.
