# MEMORY — `xRoster` (Fase 1 + v2 Olas 1 a 4)

| Metadato | Detalle |
| :--- | :--- |
| **Spec** | `REQ-2026-012`/`013` (Fase 1) · `REQ-2026-014..017` (Olas 1-4) · `REQ-2026-020` (Skipper + MCP) · `REQ-2026-021` (Piloto xManager) |
| **Estado** | **xRoster v2 + REQ-2026-020 + REQ-2026-021 TERMINADOS en código** · `tsc --noEmit` limpio · `npm test` **713/713** |
| **Última actualización** | 2026-12-02 (Skipper acotado al stack xManager) |
| **Pendiente fuera de este repo** | T-01 Fase 1 (forward en `xBackend`) · actualizar `Planning-X/Memory/INDEX.md` |

## 1. Qué es
Microservicio Docker (1.0 vCPU / 1536 MB) que conecta el War Room de WhatsApp con agentes. Fase 1: **Jarvis**,
**Sentinel**, **Tank**, **Shikamaru** (reactivos). v2 (RFC-2026-004): organización de **8 Funcionarios Digitales**
(N1 `jarvis` · N2 `atlas`, `axelrod`, `shikamaru`, `cerverus` · N3 `sentinel`, `tank`, `skipper`) con `ROLE.md`,
`SKILL.md`, `work_orders`, Risk Gate humano y presupuesto 56/24/20. Ola 1 = núcleo; Ola 2 = Jarvis N1, Axelrod, Sentinel
colaborativo y vistas v2; Ola 3 = Atlas/Tank/Shikamaru/Cerverus autónomos; Ola 4 = Skipper + Semaphore UI. Todo por `../.env.roster` (fuera del repo) → portable sin cambios de código.

## 2. Mapa del código
```
src/
  index.ts            entrada: dotenv (XROSTER_ENV_FILE | ../.env.roster, sin override) → loadConfig → createApp → start; SIGINT/SIGTERM graceful (10 s)
  app.ts              ensamblado DI (createApp(cfg, deps)); deps inyectables para tests L2
  config.ts           AppConfig tipado + ConfigError (lista todos los problemas)
  server.ts           node:http: GET /health · POST /internal/whatsapp/webhook (401/400/413/200) · /api/* → apiRouter ·
                      SPA dist/web (solo index.html, /assets/*, públicos de raíz; fallback index.html fuera de /api,/internal,/health)
  web/auth.ts         cookie xroster_session HMAC-SHA256 (12 h), timingSafeEqual, rate-limit 5 fallos/IP/15 min, fail-closed 503
  web/apiRouter.ts    REST cpanel-roster: auth, overview, control/pause, quotas, alerts(+silence), approvals(confirm/cancel), audit
  web/apiV2Router.ts  GET /api/v2/{org,work-orders(/:code),routines,budget,risk-approvals} · PUT budget/policies, org/staff/:id/budget ·
                      POST releases, risk-approvals/:code/(confirm|cancel) · WebAuth 503/401 + Origin==Host obligatorio (403) + JSON (415)
  org/ (v2 Ola 1)     yaml.ts parser acotado sin deps · orgLoader.ts fail-fast + syncStaffProfiles · toolCatalog.ts (48 tools)
                      toolRegistry.ts RBAC/L2 · workOrderStore/Service · budgetStore/budgetGuard · riskApprovalStore/riskGate
                      routineRunStore/routineScheduler · staffStore · releaseOrders · riskMessages · core.ts (createOrgCore + createOrgStores Pg|Memory)
  core/
    jarvis.ts         auth E.164, dedup, comandos deterministas, router de intenciones, firma de agentes
    approvals.ts      L1: código TK-/SH-XXX, TTL 5 min, compare-and-set (idempotente)
    evolutionClient.ts guardrail ForbiddenTargetError ANTES de HTTP + neutralize()
    webhook.ts        contrato §5.2 estricto · phone.ts (54→549 igual xBackend)
    health.ts         evaluación determinista del hash Redis (heartbeat 90 s, canales, IRD)
    text.ts           truncate(4000) + neutralize() (regla No-Astra) · logger.ts JSON-lines
  db/
    store.ts          interfaz RosterStore + tipos de las 5 tablas · memoryStore.ts (in-memory fiel, tests)
    pgStore.ts        pg.Pool → PG_XROSTER_URL; initSchema() aplica MIGRATION_PATHS = [sql/001, sql/002] en orden
    tenantsRepo.ts    SELECT read-only parametrizado sobre public.tenants (pool con default_transaction_read_only)
  providers/
    providerRouter.ts ledger obligatorio, clasificación 429, getQuotaSummary() 5h/24h
    geminiAdapter.ts  @google/genai · claudeAdapter.ts (cli `claude -p` por stdin | api Messages)
  tools/
    commandRunner.ts  spawn sin shell, timeout SIGKILL, tope de salida · ssh.ts catálogo cerrado SafeCommand, 8 s, truncado 4000
    ird.ts (GET 100.64.N.2:20135 truncado) · monitoringSource.ts (SCAN monitoring:tenant:* + HGETALL)
    planningRepo.ts   clone/pull --ff-only, lectura segura, publishDraft (solo draft/shikamaru-*)
    securityProbes.ts TLS, /internal/ 403, permisos .env, rol RO de BD (inyectables, timeout 8 s; error ≠ ok)
    semaphoreClient.ts REST L0 + runTask (inventario aprobado en código) · deployTools.ts preflight, polling, smoke, anti-SQL destructivo
  agents/ sentinel.ts · tank.ts · shikamaru.ts · axelrod.ts (alertas + 2 rutinas) · jarvisRoutines.ts (digest + pendientes)
          atlas.ts · cerverus.ts · tankRoutines.ts · shikamaruRoutines.ts · routineSupport.ts (Ola 3) · skipper.ts (Ola 4) · staffChat.ts (WhatsApp 0 tokens)
web/                         SPA cpanel-roster (Vite + React 18 + TS, sin libs de gráficos: SVG propio en components/UsageChart)
  src/api.ts                 fetch same-origin, 401 → Login global · views/{Login,Overview,Quotas,Alerts,Approvals,OrgView,BudgetView,WorkOrdersView}.tsx
deploy/nginx-roster.xisrv.xyz.conf  TLS + `location ^~ /internal/ { return 403; }` + proxy_pass 127.0.0.1:3900
org/org_chart.yaml · org/roles/<8>/ROLE.md · org/skills/<23>/SKILL.md   (copiado a la imagen: `COPY org ./org`)
sql/001_init_xrosterdb.sql (5 tablas, idempotente) · sql/002_org_v2_core.sql (7 tablas v2 + budget_source/is_emergency_reserve al ledger)
test/*.test.ts (npm test) · test/sql/*.test.ts (npm run test:sql, requiere TEST_PG_URL) · scripts/run-tests.mjs (runner portable)
```

## 3. Decisiones técnicas
- **Determinismo antes que LLM:** comandos, menciones y la pista "caído/down/alertas" → Sentinel; Gemini solo clasifica lo ambiguo.
- **Dedup:** `agent_audit_log.message_id UNIQUE`. from_me / grupo ajeno se ignoran sin auditar. Webhook responde 200 antes de procesar.
- **Approvals:** código de 3 dígitos (amplía a 4/5 ante colisiones; no recicla). Todo handler revalida su payload.
- **Sentinel:** filas solo para no-ok; silencio por tenant (`sentinel_silenced_until:{pos}` + `silenced_until`) y global
  (`sentinel_silenced_all_until`). Envío fallido no marca `last_notified_at` (reintenta). `>SENTINEL_STORM_THRESHOLD` eventos/tick → 1
  mensaje; RECUPERADO solo si la caída fue notificada. Todo se persiste en `sentinel_alert_state`; solo `SENTINEL_NOTIFY_COMPONENTS`
  (default `proxmox`) avisa por WhatsApp, tras gracia desde `first_seen_at` (VM 2 min / IRD 10 min; un cambio de severidad no
  reinicia el reloj). `SENTINEL_NOTIFY_REMINDERS=false` (default): solo new / changed / RECUPERADO.
- **Tank:** rechaza cualquier intento de shell con límites de palabra Unicode-aware (`\b` de JS rompe con acentos). Restart =
  `systemctl restart <unit>` (`sudo -n` si `SSH_USER≠root`) + post-check; override `TANK_SERVICE_UNITS`. Evidencia IA ≤4000.
- **Shikamaru:** auth git por `GIT_CONFIG_*` (token nunca en argv); `assertSafePushArgs` bloquea `main`, `--force`, `--mirror`, `--delete`,
  `--all`; push con refspec explícito a `refs/heads/draft/shikamaru-<slug>`; siempre vuelve a `main`.
- **Lookup de tenants:** `position::text = $1 OR tenantid = $1 OR tenantid = 'server'||$1 OR name ILIKE $2`
  (en `public.tenants` no existe columna `tag`; `tenantid` canónico es `server<position>`).
- **No-Astra:** `neutralize()` en ProviderRouter y EvolutionClient; test sobre `src/ sql/ org/ test/ web/src/` +
  `web/index.html` (substring case-insensitive: verbos como "arr·astrar" también fallan; armar el término por partes).
- **cpanel-roster:** mismo `ApprovalManager` que WhatsApp; fallo de Evolution no revierte ni da 500. Overview tolera Redis/DB caídos.
  CSRF: SameSite=Lax + `Origin == Host` en no-GET; `X-Real-IP` solo desde loopback/red privada; POST/PUT exigen JSON.
- **Build web:** solo en el Dockerfile (Vite → `/app/dist/web`). Sin `dist/web/index.html` no hay SPA (404).
## 3b. Decisiones v2 — Ola 1 (REQ-2026-014)
- **Arranque:** `createApp` carga `org/` sincrónicamente (OrgLoadError lista TODOS los problemas y aborta antes de abrir
  puertos); `start()` = initSchema (001+002) → upsert `staff_profiles` (preserva `status`) → HTTP → Sentinel → scheduler.
- **YAML acotado:** bloque, flujo `[a, b]`, escalares tipados. Rechaza tabs, anclas/tags, `|`/`>`, duplicadas, planos con `: ` y claves
  desconocidas. ROLE.md repite level/reports_to/can_delegate_to y debe coincidir con org_chart.yaml.
- **Validación:** 8 roles exactos, 1 raíz N1, sin ciclos, Σ budget_share_pct ≤ 80, umbrales 60<75<80, skills con el rol en `owners`, tools
  del catálogo. Rutinas `every` | `at` (+`days`, UTC-3, recuperación 10 min) | `trigger: on_demand`.
- **ToolRegistry:** desconocida → PROHIBITED → RBAC → riesgo. `invoke` solo LOW; MEDIUM/HIGH solo vía `executeApproved` (RiskGate).
  Rechazos → `agent_audit_log` (`toolreg:<uuid>`, status `unauthorized`, metadata.kind `tool_registry`) para Cerverus.
- **work_orders:** `WO-NNNN`; handoff exige `hop_count < max_hops` (si no → MaxHopsExceededError + `blocked`); `cancelled` exige motivo;
  `can_delegate_to` no se enforcea. Pg: claim `FOR UPDATE SKIP LOCKED`; comentar no toca `updated_at`.
- **BudgetGuard:** input+output por proveedor/ventana (5h y 24h); sin política → fail-closed (solo P0/humano). ≥100% deniega todo; ≥80%
  contención → `emergency_reserve` (P0/humano); agente < su 7% → `base`; Σ excedentes < 24% → `flexible`; si no, deniega. Gana la ventana
  más restrictiva. Alertas 60/75/80 deduplicadas por `UNIQUE(provider, window_key, threshold)`.
- **RiskGate:** nivel = máx(tool, 5 dimensiones). `RK-NNNN`, TTL 5 min, CAS (handler 1 vez), fallo → `failed`. Solo humanos deciden. HIGH
  exige `security_review` de Cerverus; VETO exige `overrideVeto`. Eventos vinculados a la WO.
- **Scheduler:** pre-check → `skipped_no_work` (0 tokens) | BudgetGuard → `skipped_budget` | run. `deterministic: true` omite BudgetGuard.
## 3c. Decisiones v2 — Ola 2 (REQ-2026-015)
- **Cableado (`app.ts`):** `budgetLimits` siembra políticas sin pisar ediciones; `ProviderRouter` usa `BudgetGuard` (sin política
  → `BudgetDeniedError` salvo P0/humano); `onBudgetAlert` → Axelrod; Sentinel recibe `workOrders`; 4 rutinas deterministas.
- **Cuotas:** `staff_profiles` manda sobre ROLE.md (`metadata.budget_override`). Techo = 100 − mayor reserva vigente (80%).
- **Política:** reserva ≥ 20% (piso del organigrama); `contention_pct = 100 − reserva` y debe superar `alert_pct`; si la suma
  de cuotas no entra → 400 `budget_cap_exceeded`. Mutaciones v2 sin `Origin` → 403 (más estricto que v1).
- **Risk Gate web:** 409 veto/`security_review_required`/`not_pending`, 410 `expired`, 403 si el usuario web es homónimo de un funcionario.
## 3d. Decisiones v2 — Ola 3 (REQ-2026-016) · cero tablas, cero deps y ROLE.md sin cambios
- **Cableado:** Cerverus → Atlas → Tank → Shikamaru → Axelrod → Jarvis (el digest lee los cortes del mismo tick). Solo Shikamaru usa LLM.
- **RBAC sin ampliar:** Tank/Shikamaru no tienen `wo.create`/`wo.update_status` completos: Atlas crea (`openFor`, hereda saltos restantes),
  devuelve a cola (`release`: 3 fallos → blocked) y pasa a `awaiting_risk_approval` a su pedido. PAUSAR suspende Atlas-triaje/Tank/Shikamaru.
- **Handlers productivos:** `ssh.xworker_action` (solo `restart_service` whitelisted; multicast/streamer = HIGH, xmanager = MEDIUM) y
  `git.create_docs_branch` (solo si `payload.publish_draft === true`; revalida rama). Ambos exclusivamente vía `RiskGate.confirm`.
- **Atlas:** seguimiento >2 h (1/día), `blocked` → elevada a jarvis en el timeline, concilia RK decididas/vencidas y cierra solo si quien
  detectó (`payload.source`) comentó `✅`. SLA P0 1 h · P1 4 h · P2 24 h · P3 72 h. Tickets RO: `is_archived=false AND status<>'terminado'`.
- **Cerverus:** marca de agua + ids en `cerverus_sentinel_state` (24 h; un P0 no entregado se reintenta); RBAC abre orden sin P0; fuerza
  bruta repite P0 cada 1 h como máximo. 401/429 = solo login de cpanel, en memoria (se pierde al reiniciar). Dictamen HIGH por
  `riskGate.onHighRisk`; si falla, queda sin dictamen y no se confirma. Los findings nombran la ruta, nunca el secreto.
- **Shikamaru:** commit asentado en `shikamaru_last_sync`; headroom lo dispara Axelrod (hourly) con Claude <40% en todas las ventanas.
## 3e. Decisiones v2 — Ola 4 (REQ-2026-017) · cero tablas, cero deps, cero llaves SSH
- **Whitelist doble:** proyecto 1 y templates 9, 10, 11, 13, 15 en `APPROVED_TEMPLATES`; el entorno solo acota (`ConfigError` si amplía). Sin token = blocked.
- **Orden de release** (`payload.kind='release'`): `project_id`, `template_id`, `rollback_plan` obligatorios; opcionales `rollback_template_id`,
  `previous_ref`, `git_branch`, `limit`, `debug`, `smoke_test_url`, `sql_preview`, `arguments` (se audita, no viaja a Semaphore).
- **Ejecución:** el handler exige RK confirmada + dictamen, revalida preflight y bloquea por template en proceso. Dry-run si la config **o**
  lo aprobado lo dicen. Estado desconocido de Semaphore = tarea activa. La salida conserva el final (≤4000) sin credenciales ni ANSI.
- **Contingencia:** blocked + P0 + `deploy.rollback` HIGH (nunca automático; espera a que la tarea fallida termine). Rechazo 4xx del disparo
  o preflight = sin rollback. Rollback OK → orden `cancelled` con motivo. Cerverus marca [10, 11] flota por sí mismo.
- **Interacción v2 (2026-12-01):** `releaseOrders.ts` es la única alta de releases (WhatsApp `@Skipper deploy <id> <rollback>` y `POST /api/v2/releases`):
  crea la WO como `jarvis` con `requested_by`/`channel` (nunca `source`: Atlas lo usa para cerrar) y no ejecuta nada; `deploy` solo al inicio del texto.
  `CONFIRMAR|CANCELAR RK-` → RiskGate (`decidedBy` = teléfono); `OVERRIDE` supera un veto, no la falta de dictamen. Overview lee org + staff_profiles.
## 3f. Alcance de Skipper (2026-12-02): SOLO stack xManager
- `org/release_catalog.yaml` = `xclientsql` (9/11) → `xmanager` (13/10) → `cpanel-client` (null, `SEMAPHORE_TEMPLATE_CPANEL_CLIENT`). xBackend, xServerSQL,
  backup_xserversql, cpanel-admin y proxmox-iptables se despliegan **por IA o manualmente** (planner → `unknown_target`).
- `RETIRED_TEMPLATES` {12 Proxmox Iptables, 14 xServerSQL}: nunca se disparan (`isTemplateEnabled`), ni se reasignan en el catálogo, ni en legacy.
- `.env` viejo no rompe el arranque: `LEGACY_TEMPLATE_ENVS` (5 `SEMAPHORE_TEMPLATE_*`) → `catalog.ignoredEnv`; 12/14 en `SEMAPHORE_ALLOWED_TEMPLATES` →
  `cfg.ignoredLegacyEnv`; `app.ts` avisa por `logger.warn`. Otra `SEMAPHORE_TEMPLATE_*` desconocida sigue abortando. Solo-12/14 → whitelist vacía.
- Backup preventivo + `smoke_test_url` siguen genéricos (satélites): tests con `BACKUP_SATELLITES` de `test/helpers.ts`.
## 4. Operación
- Entorno: `cp .env.example ../.env.roster` (fuera de git; compose `env_file`; `src/index.ts` lo lee desde `cwd`,
  override `XROSTER_ENV_FILE`, sin pisar el entorno). Compose: `docker compose --env-file ../.env.roster up -d --build`.
- `npm run dev` (tsx watch). SSH en `/run/secrets/ssh_key` (ro); volúmenes `/data/xPlanning`, `~/.claude` (`CLAUDE_PROVIDER=cli`
  requiere `claude` autenticado). Redis/IRD/SSH vía Tailscale `100.64.N.*`. `npm run test:sql`: `TEST_PG_URL` a un PostgreSQL local (BD efímera).
- cpanel-roster: `ROSTER_WEB_USER/PASSWORD`, `ROSTER_SESSION_SECRET` (`openssl rand -hex 32`) y `ROSTER_COOKIE_SECURE` en
  `../.env.roster`. Nginx: `deploy/nginx-roster.xisrv.xyz.conf` → sites-available, `certbot --nginx -d roster.xisrv.xyz`, `nginx -t && reload`.
## 5. Verificación
- 2026-12-02: `tsc --noEmit` (raíz y `web/`) → 0 errores · `npm test` → **713/713** · `npm run build` y `build:mcp` OK. Prohibido build local de `web/`.
- **REQ-2026-020 (TERMINADA):** `org/release_catalog.yaml` + `releaseCatalog.ts` + `releasePlanner.ts`, Skipper multi-etapa, `/api/m2m/v1/*`, MCP `mcp/` (7 tools) y 4 playbooks `xAnsible/deploy/`.
- **REQ-2026-021 (TERMINADA en código):** `tools/xmanagerClient.ts` (`8s` diagnose / `12s` restart), `POST /internal/support-ticket` (idempotente por `ticket_id`), `core/restartCooldown.ts` (15 min por `(pos, channelid)`, override `CONFIRMAR RK-… OVERRIDE`), `agents/channelTriage.ts` (`Sentinel` L0 + `@Sentinel diagnosticar` → `CONFIRMAR RK-` → `Tank` L1 + post-check 20 s). Env requeridos: `XMANAGER_APIKEY` y `XMANAGER_INTERNAL_PORT` (default `3000`).
## 6. Compromiso de completitud
- [x] Olas 1-4 (`REQ-2026-014..017`), Skipper + MCP (`REQ-2026-020`) y Piloto Canales `xManager` (`REQ-2026-021`): código verificado.
- [ ] Producción: configurar `XMANAGER_APIKEY`, `XMANAGER_INTERNAL_PORT`, `XROSTER_SUPPORT_WEBHOOK_URL` (`xBackend`), `SEMAPHORE_TEMPLATE_CPANEL_CLIENT` (quitar las legadas y 12/14), `XROSTER_M2M_TOKEN`, `SEMAPHORE_API_TOKEN`, `CERVERUS_*`, `BUDGET_*`, probar en 1 cabecera piloto y subir `proxy_read_timeout` Nginx.
- Regla: este archivo ≤150 líneas; consolidar en vez de acumular.
