-- Tenant routing tier registry in AUTH_DB (D1).
-- Resolved alongside live membership on every authenticated /mcp request.
CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" TEXT PRIMARY KEY NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'enterprise')),
  "db_binding" TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK ("db_binding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "updated_at" INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS "idx_tenants_tier" ON "tenants" ("tier");
