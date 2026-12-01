---
id: headend-diagnostics
name: "Diagnóstico de cabeceras"
owners: [tank]
max_risk: LOW
description: "Diagnosticar cabeceras/Proxmox/moduladores en modo RO y proponer remediación"
---
# Diagnóstico de cabeceras (`headend-diagnostics`)

## Procedimiento
1. Leer el tenant con `pg_xserver.tenants_ro`.
2. Ejecutar el catálogo cerrado `ssh.xworker_ro` (salida truncada a 4000 caracteres).
3. Leer telemetría de moduladores con `xdevices.read_status`.
4. Registrar el diagnóstico en la `work_order`; si hace falta actuar, pasar a `safe-remediation-proposal`.

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW` (solo lectura).
