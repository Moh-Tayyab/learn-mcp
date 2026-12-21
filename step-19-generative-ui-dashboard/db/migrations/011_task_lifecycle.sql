-- Migration 011: MCP Tasks Extension Lifecycle Columns on public.sales_reports

DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'sales_reports'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.sales_reports DROP CONSTRAINT %I', constraint_rec.conname);
  END LOOP;
END
$$;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN (
    'running',
    'awaiting_confirmation',
    'awaiting_approval',
    'published',
    'refused',
    'failed',
    'cancelled'
  ));

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS status_message TEXT,
  ADD COLUMN IF NOT EXISTS estimated_orders INTEGER NOT NULL DEFAULT 0 CHECK (estimated_orders >= 0),
  ADD COLUMN IF NOT EXISTS estimated_pages INTEGER NOT NULL DEFAULT 0 CHECK (estimated_pages >= 0),
  ADD COLUMN IF NOT EXISTS total_pages INTEGER NOT NULL DEFAULT 0 CHECK (total_pages >= 0),
  ADD COLUMN IF NOT EXISTS require_manager_approval BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS input_request_key TEXT,
  ADD COLUMN IF NOT EXISTS input_request_json JSONB,
  ADD COLUMN IF NOT EXISTS input_response_json JSONB,
  ADD COLUMN IF NOT EXISTS ttl_ms BIGINT NOT NULL DEFAULT 86400000,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
