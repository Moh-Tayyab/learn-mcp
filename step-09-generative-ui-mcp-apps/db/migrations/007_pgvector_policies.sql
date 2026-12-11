-- Migration 007: pgvector Semantic Search & Forced RLS on Policies and Product Descriptions

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Tenant-scoped policy documents (header metadata)
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id      TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- 2. One passage per rule, with 1,024-dim bge-m3 embedding + generated FTS tsvector
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id      TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line        INTEGER NOT NULL CHECK (line > 0),
  content     TEXT NOT NULL,
  embedding   vector(1024) NOT NULL,
  search_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- 3. Add description + 1,024-dim description embedding + FTS vector to existing products table
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'search_tsv'
  ) THEN
    ALTER TABLE public.products
      ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (
        to_tsvector('english', coalesce(sku, '') || ' ' || coalesce(name, '') || ' ' || coalesce(description, ''))
      ) STORED;
  END IF;
END
$$;

-- 4. Indexes: HNSW cosine vector indexes + GIN full-text indexes
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_policy_passages_search_tsv
  ON public.policy_passages
  USING gin (search_tsv);

CREATE INDEX IF NOT EXISTS idx_products_search_tsv
  ON public.products
  USING gin (search_tsv);

-- 5. Least-privilege table permissions & TRUNCATE locks
REVOKE ALL ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.policy_documents, public.policy_passages FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM stockroom_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.policy_documents,
      public.policy_passages
    TO stockroom_app;

    GRANT UPDATE (description, description_embedding) ON TABLE public.products TO stockroom_app;
  END IF;
END
$$;

-- 6. Enable & FORCE Row-Level Security (USING + WITH CHECK on current_setting)
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.policy_documents;
CREATE POLICY tenant_isolation_select ON public.policy_documents
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.policy_documents;
CREATE POLICY tenant_isolation_insert ON public.policy_documents
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.policy_documents;
CREATE POLICY tenant_isolation_update ON public.policy_documents
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_delete ON public.policy_documents;
CREATE POLICY tenant_isolation_delete ON public.policy_documents
  FOR DELETE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_select ON public.policy_passages;
CREATE POLICY tenant_isolation_select ON public.policy_passages
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.policy_passages;
CREATE POLICY tenant_isolation_insert ON public.policy_passages
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.policy_passages;
CREATE POLICY tenant_isolation_update ON public.policy_passages
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_delete ON public.policy_passages;
CREATE POLICY tenant_isolation_delete ON public.policy_passages
  FOR DELETE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
