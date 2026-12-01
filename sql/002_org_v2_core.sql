-- xrosterdb — xRoster v2 Ola 1: núcleo organizacional (REQ-2026-014 §5.1 · RFC-2026-004 §4.6).
-- Idempotente y no destructiva: se aplica N veces después de 001_init_xrosterdb.sql (PgRosterStore.initSchema).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Perfiles de Funcionarios Digitales (sincronizados desde org/roles/*/ROLE.md)
CREATE TABLE IF NOT EXISTS public.staff_profiles (
    agent_id          TEXT PRIMARY KEY,
    display_name      TEXT NOT NULL,
    org_level         SMALLINT NOT NULL CHECK (org_level BETWEEN 1 AND 3),
    role_title        TEXT NOT NULL,
    reports_to        TEXT NOT NULL,
    budget_share_pct  NUMERIC(5,2) NOT NULL DEFAULT 7.00 CHECK (budget_share_pct >= 0 AND budget_share_pct <= 80),
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'throttled')),
    role_hash         TEXT NOT NULL,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Órdenes de Trabajo Inter-Agentes
CREATE TABLE IF NOT EXISTS public.work_orders (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code              TEXT NOT NULL UNIQUE,
    title             TEXT NOT NULL,
    created_by        TEXT NOT NULL REFERENCES public.staff_profiles(agent_id),
    assigned_to       TEXT NOT NULL REFERENCES public.staff_profiles(agent_id),
    priority          TEXT NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'awaiting_risk_approval', 'blocked', 'done', 'cancelled')),
    hop_count         SMALLINT NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
    max_hops          SMALLINT NOT NULL DEFAULT 4 CHECK (max_hops BETWEEN 1 AND 10),
    payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
    result            JSONB,
    claimed_at        TIMESTAMPTZ,
    closed_at         TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_work_orders_assigned_status ON public.work_orders (assigned_to, status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_work_orders_payload_gin ON public.work_orders USING GIN (payload);

-- 3. Bitácora Inmutable de Handoffs y Eventos de Órdenes
CREATE TABLE IF NOT EXISTS public.work_order_events (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    work_order_id     UUID NOT NULL REFERENCES public.work_orders(id) ON DELETE CASCADE,
    actor_id          TEXT NOT NULL,
    event_type        TEXT NOT NULL CHECK (event_type IN ('created', 'claimed', 'handoff', 'comment', 'security_review', 'risk_requested', 'status_changed', 'closed')),
    from_agent        TEXT,
    to_agent          TEXT,
    details           JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wo_events_wo_created ON public.work_order_events (work_order_id, created_at);

-- 4. Historial de Ejecuciones de Rutinas Periódicas
CREATE TABLE IF NOT EXISTS public.routine_runs (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    routine_id        TEXT NOT NULL,
    agent_id          TEXT NOT NULL REFERENCES public.staff_profiles(agent_id),
    precheck_passed   BOOLEAN NOT NULL,
    llm_invoked       BOOLEAN NOT NULL DEFAULT FALSE,
    tokens_used       INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL CHECK (status IN ('skipped_no_work', 'skipped_budget', 'ok', 'error')),
    summary           TEXT,
    duration_ms       INTEGER NOT NULL DEFAULT 0,
    started_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_routine_runs_agent_started ON public.routine_runs (agent_id, started_at DESC);

-- 5. Aprobaciones con Análisis de Riesgo y Dictamen de Seguridad (Cerverus)
CREATE TABLE IF NOT EXISTS public.risk_approvals (
    code              TEXT PRIMARY KEY,
    agent_id          TEXT NOT NULL REFERENCES public.staff_profiles(agent_id),
    work_order_id     UUID REFERENCES public.work_orders(id) ON DELETE SET NULL,
    tool_id           TEXT NOT NULL,
    risk_level        TEXT NOT NULL CHECK (risk_level IN ('MEDIUM', 'HIGH')),
    summary           TEXT NOT NULL,
    risk_analysis     JSONB NOT NULL,
    security_review   JSONB,
    action_payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired', 'failed')),
    decided_by        TEXT,
    decided_channel   TEXT,
    expires_at        TIMESTAMPTZ NOT NULL,
    decided_at        TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_risk_approvals_status_exp ON public.risk_approvals (status, expires_at);

-- 6. Políticas y Alertas de Presupuesto (56/24/20)
CREATE TABLE IF NOT EXISTS public.budget_policies (
    provider                TEXT PRIMARY KEY CHECK (provider IN ('gemini', 'claude')),
    window_5h_token_limit   BIGINT NOT NULL,
    window_24h_token_limit  BIGINT NOT NULL,
    emergency_reserve_pct   NUMERIC(5,2) NOT NULL DEFAULT 20.00 CHECK (emergency_reserve_pct BETWEEN 10 AND 50),
    warn_pct                NUMERIC(5,2) NOT NULL DEFAULT 60.00,
    alert_pct               NUMERIC(5,2) NOT NULL DEFAULT 75.00,
    contention_pct          NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.budget_alerts_sent (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider          TEXT NOT NULL,
    window_key        TEXT NOT NULL,
    threshold_code    TEXT NOT NULL CHECK (threshold_code IN ('WARNING_60', 'RISK_ALERT_75', 'CONTENTION_80')),
    usage_pct         NUMERIC(6,2) NOT NULL,
    details           JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (provider, window_key, threshold_code)
);

-- Extensión no destructiva a quota_usage_ledger existente
ALTER TABLE public.quota_usage_ledger
    ADD COLUMN IF NOT EXISTS is_emergency_reserve BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS budget_source TEXT NOT NULL DEFAULT 'base';
