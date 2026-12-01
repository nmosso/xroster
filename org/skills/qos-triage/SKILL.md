---
id: qos-triage
name: "Triage de QoS"
owners: [sentinel]
max_risk: LOW
description: "Evaluar alertas QoS confirmadas y abrir work_orders con telemetría completa"
---
# Triage de QoS (`qos-triage`)

## Procedimiento
1. Confirmar la alerta tras la ventana de gracia (2 min VMs/Proxmox, 10 min IRD).
2. Adjuntar telemetría (Redis, InfluxDB, IRD, Proxmox) al payload.
3. Abrir `work_order` a `tank` con copia a `atlas`.
4. Caída total de nodo → escalamiento P0 (`whatsapp.escalate_p0_qos`).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
