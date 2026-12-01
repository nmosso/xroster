---
id: safe-remediation-proposal
name: "Propuesta de remediación segura"
owners: [tank]
max_risk: MEDIUM
description: "Construir ficha de riesgo + plan de rollback para acciones L1 en infraestructura"
---
# Propuesta de remediación segura (`safe-remediation-proposal`)

## Procedimiento
1. Describir la acción exacta (`ssh.xworker_action` / `xdevices.atomic_action`).
2. Completar las 5 dimensiones: impacto, reversibilidad, exposición, seguridad y presupuesto.
3. Incluir plan de rollback verificado.
4. Solicitar aprobación con `risk.request_approval`; no ejecutar hasta la confirmación humana.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `MEDIUM`/`HIGH`; siempre pasa por el Risk Gate humano.
