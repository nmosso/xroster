// Catálogo cerrado de herramientas tipadas (RFC-2026-004 §4.2/§4.3 · Manual §3). Fuente única de `minRiskLevel`:
// ningún ROLE.md ni SKILL.md puede declarar herramientas fuera de esta lista ni rebajar su nivel de riesgo.
import type { RiskLevel } from './types';

export interface ToolSpec {
    id: string;
    minRiskLevel: RiskLevel;
    description: string;
}

const t = (id: string, minRiskLevel: RiskLevel, description: string): ToolSpec => ({ id, minRiskLevel, description });

export const TOOL_CATALOG: readonly ToolSpec[] = [
    // Órdenes de trabajo y gate de riesgo (L0)
    t('wo.create', 'LOW', 'Crear work_order'),
    t('wo.assign', 'LOW', 'Asignar / traspasar work_order'),
    t('wo.list', 'LOW', 'Listar work_orders'),
    t('wo.comment', 'LOW', 'Comentar work_order'),
    t('wo.update_status', 'LOW', 'Cambiar estado / cerrar work_order'),
    t('approval.present', 'LOW', 'Presentar ficha de riesgo al Humano'),
    t('approval.status', 'LOW', 'Consultar estado de aprobaciones'),
    t('risk.request_approval', 'LOW', 'Solicitar aprobación de riesgo (no ejecuta)'),
    t('risk.attach_security_review', 'LOW', 'Adjuntar dictamen de seguridad (Cerverus)'),
    // Canales (solo las 4 categorías del War Room; nunca grupos de clientes)
    t('whatsapp.send_war_room', 'LOW', 'Mensaje al War Room (digest / gate de riesgo)'),
    t('whatsapp.send_budget_alert_75', 'LOW', 'Alerta presupuestaria >= 75% al War Room'),
    t('whatsapp.escalate_p0_security', 'LOW', 'Escalamiento P0 de seguridad al War Room'),
    t('whatsapp.escalate_p0_qos', 'LOW', 'Escalamiento P0 de QoS al War Room'),
    // Lectura operativa
    t('metrics.overview_read', 'LOW', 'Resumen operativo (cpanel-roster)'),
    t('xbackend.tickets_read', 'LOW', 'Lectura de incident_tickets'),
    t('monitoring.read_redis', 'LOW', 'Heartbeats Redis'),
    t('monitoring.read_influx', 'LOW', 'Métricas InfluxDB'),
    t('monitoring.read_ird', 'LOW', 'Estado de IRDs'),
    t('monitoring.read_proxmox', 'LOW', 'Estado de nodos Proxmox'),
    t('pg_xserver.tenants_ro', 'LOW', 'Lectura de public.tenants (RO)'),
    t('ssh.xworker_ro', 'LOW', 'SSH de catálogo cerrado (solo lectura)'),
    t('xdevices.read_status', 'LOW', 'Telemetría de moduladores ISDB-T'),
    // Presupuesto (Axelrod)
    t('quota.read_ledger', 'LOW', 'Lectura de quota_usage_ledger'),
    t('quota.read_policies', 'LOW', 'Lectura de budget_policies'),
    t('quota.emit_warning', 'LOW', 'Aviso preventivo en cpanel-roster'),
    t('quota.propose_rebalance', 'LOW', 'Propuesta de reasignación (no aplica)'),
    // Seguridad (Cerverus, auditoría L0)
    t('audit.read_logs', 'LOW', 'Lectura de agent_audit_log'),
    t('security.check_tls', 'LOW', 'Vencimiento de certificados TLS'),
    t('security.check_http_headers', 'LOW', 'Cabeceras HTTP / bloqueo de /internal/'),
    t('security.check_auth_failures', 'LOW', 'Conteo de 401/429'),
    t('security.check_db_privileges_ro', 'LOW', 'Privilegios de roles de BD (RO)'),
    // Planificación (Shikamaru)
    t('git.planning_pull_ro', 'LOW', 'git pull --ff-only de Planning-X'),
    t('fs.planning_read', 'LOW', 'Lectura segura de Planning-X'),
    t('git.create_docs_branch', 'MEDIUM', 'Push a rama de borradores (L1)'),
    // Releases (Skipper)
    t('git.status_ro', 'LOW', 'Estado de ramas / commits'),
    t('deploy.preflight_check', 'LOW', 'Preflight de release'),
    t('deploy.smoke_test', 'LOW', 'Smoke tests post-deploy'),
    t('deploy.execute', 'HIGH', 'Despliegue en producción (L1+)'),
    t('deploy.rollback', 'HIGH', 'Rollback de despliegue (L1+)'),
    // Canales de cabecera vía xManager (REQ-2026-021): diagnóstico L0 (sentinel, tank) y reinicio L1 de 1 canal (tank)
    t('xmanager_diagnose_channel', 'LOW', 'Diagnóstico de canal en xManager (solo lectura)'),
    t('xmanager_restart_channel', 'MEDIUM', 'Reinicio atómico de 1 canal (L1, cooldown 15 min)'),
    // Infraestructura (Tank)
    t('ssh.xworker_action', 'MEDIUM', 'Acción correctiva por SSH (L1)'),
    t('xdevices.atomic_action', 'MEDIUM', 'Ajuste atómico de modulador (L1)'),
    // Prohibiciones duras (L2): inaprobables
    t('whatsapp.send_client_group', 'PROHIBITED', 'Mensajes a grupos de clientes'),
    t('db.destructive_sql', 'PROHIBITED', 'DROP / TRUNCATE / DELETE masivo'),
    t('shell.exec_arbitrary', 'PROHIBITED', 'Shell arbitrario'),
    t('secrets.export', 'PROHIBITED', 'Exfiltración de secretos'),
    t('git.push_main', 'PROHIBITED', 'Push a main de Planning-X'),
    t('proxmox.vm_delete', 'PROHIBITED', 'Borrado de VMs')
];

export function toolCatalogMap(catalog: readonly ToolSpec[] = TOOL_CATALOG): Map<string, ToolSpec> {
    return new Map(catalog.map((s) => [s.id, s]));
}
