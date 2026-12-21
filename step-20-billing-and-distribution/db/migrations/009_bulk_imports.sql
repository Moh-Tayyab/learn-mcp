-- Migration 009: Idempotent Bulk Order Imports with Forced RLS & Per-Row Audit

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER CHECK (import_row_number IS NULL OR import_row_number > 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_org_import_row
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.imports (
  org_id             TEXT NOT NULL,
  import_id          TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  request_id         TEXT NOT NULL,
  source_name        TEXT NOT NULL DEFAULT 'csv-upload' CHECK (char_length(source_name) BETWEEN 1 AND 120),
  status             TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  total_rows         INTEGER NOT NULL CHECK (total_rows >= 0),
  total_batches      INTEGER NOT NULL CHECK (total_batches >= 0),
  rows_succeeded     INTEGER NOT NULL DEFAULT 0 CHECK (rows_succeeded >= 0),
  rows_failed        INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  batches_processed  INTEGER NOT NULL DEFAULT 0 CHECK (batches_processed >= 0),
  failure_reason     TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS idx_imports_org_user_created
  ON public.imports (org_id, started_by_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.import_batches (
  org_id       TEXT NOT NULL,
  import_id    TEXT NOT NULL,
  batch_index  INTEGER NOT NULL CHECK (batch_index >= 0),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_index),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id        TEXT NOT NULL,
  import_id     TEXT NOT NULL,
  row_number    INTEGER NOT NULL CHECK (row_number > 0),
  status        TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused')),
  order_id      TEXT,
  error_message TEXT,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE SET NULL (order_id)
);

CREATE INDEX IF NOT EXISTS idx_import_row_results_status
  ON public.import_row_results (org_id, import_id, status, row_number);

REVOKE ALL ON TABLE
  public.imports,
  public.import_batches,
  public.import_row_results
FROM PUBLIC;

REVOKE TRUNCATE ON TABLE
  public.imports,
  public.import_batches,
  public.import_row_results
FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE
      public.imports,
      public.import_batches,
      public.import_row_results
    FROM stockroom_app;

    REVOKE TRUNCATE ON TABLE
      public.imports,
      public.import_batches,
      public.import_row_results
    FROM stockroom_app;

    GRANT SELECT, INSERT, UPDATE ON TABLE
      public.imports,
      public.import_batches,
      public.import_row_results
    TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.imports;
CREATE POLICY tenant_isolation_select ON public.imports
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.imports;
CREATE POLICY tenant_isolation_insert ON public.imports
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.imports;
CREATE POLICY tenant_isolation_update ON public.imports
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_select ON public.import_batches;
CREATE POLICY tenant_isolation_select ON public.import_batches
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.import_batches;
CREATE POLICY tenant_isolation_insert ON public.import_batches
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.import_batches;
CREATE POLICY tenant_isolation_update ON public.import_batches
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_select ON public.import_row_results;
CREATE POLICY tenant_isolation_select ON public.import_row_results
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.import_row_results;
CREATE POLICY tenant_isolation_insert ON public.import_row_results
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.import_row_results;
CREATE POLICY tenant_isolation_update ON public.import_row_results
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
