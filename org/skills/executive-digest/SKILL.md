---
id: executive-digest
name: "Resumen Ejecutivo Diario"
owners: [jarvis]
max_risk: LOW
description: "Consolidar 24 h de operación, cuotas y seguridad en menos de 15 líneas para WhatsApp"
---
# Resumen Ejecutivo Diario (`executive-digest`)

## Procedimiento
1. Leer `metrics.overview_read`: estado QoS, `work_orders` abiertas/cerradas y aprobaciones pendientes.
2. Incluir consumo 56/24/20 por proveedor (ventanas 5 h y 24 h) y estado de Modo Contención.
3. Agregar hallazgos de seguridad de `cerverus` de las últimas 24 h (solo los relevantes para Dirección).
4. Redactar en 15 líneas o menos, terminología neutra, sin datos sensibles.
5. Enviar con `whatsapp.send_war_room` (categoría 1: digest diario).

## Reglas
- Este procedimiento no otorga permisos: solo se ejecutan herramientas de `allowed_tools` (ToolRegistry).
- Riesgo máximo: `LOW`.
