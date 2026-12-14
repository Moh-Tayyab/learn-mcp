import type { SqlExecutor } from "./db.js";
import type { TenantContext } from "./tenant.js";

export interface CompanyPlaybook {
  readonly orgId: string;
  readonly salesTargets: string;
  readonly productTerms: string;
  readonly signOffSteps: string;
  readonly updatedAt: string;
  readonly source: "database" | "default";
}

export interface UpdateCompanyPlaybookInput {
  readonly salesTargets?: string;
  readonly productTerms?: string;
  readonly signOffSteps?: string;
}

const DEFAULT_SHARED_PLAYBOOK: Omit<CompanyPlaybook, "orgId" | "updatedAt" | "source"> = {
  salesTargets:
    "Target 12+ active wholesale orders and 500,000 PKR monthly revenue with Net 15 collection discipline.",
  productTerms:
    "Use internal SKU names in quotes (e.g. OIL-5L, RICE-10K, COLD-24L); minimum dispatch is 5 cartons.",
  signOffSteps:
    "Verify discount eligibility via search_sales_policy before confirming; opening discounts >10% require regional sales manager sign-off.",
};

const DEFAULT_ENTERPRISE_PLAYBOOK: Omit<CompanyPlaybook, "orgId" | "updatedAt" | "source"> = {
  salesTargets:
    "Maintain 98%+ on-time cold-chain SLA and quarterly contract growth in USD across hypermarket accounts.",
  productTerms:
    "Quote bulk drum and export cryo SKUs (ENT-OIL-20L, ENT-RICE-25K, ENT-COOL-50L) under Net 30 enterprise terms.",
  signOffSteps:
    "Finance director sign-off is mandatory for any discount above the strict 5% enterprise cap prior to order confirmation.",
};

function defaultPlaybookFor(tenant: Pick<TenantContext, "orgId" | "tier">): CompanyPlaybook {
  const base =
    tenant.tier === "enterprise" ? DEFAULT_ENTERPRISE_PLAYBOOK : DEFAULT_SHARED_PLAYBOOK;
  return {
    orgId: tenant.orgId,
    ...base,
    updatedAt: "1970-01-01T00:00:00.000Z",
    source: "default",
  };
}

/**
 * Load the active company's playbook under transaction-local Forced RLS.
 * Falls back to tier-appropriate Stockroom defaults until an admin saves company-specific terms.
 */
export async function getCompanyPlaybookFromDb(
  tx: SqlExecutor,
  tenant: Pick<TenantContext, "orgId" | "tier">,
): Promise<CompanyPlaybook> {
  const res = await tx.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string | Date;
  }>(
    `SELECT org_id, sales_targets, product_terms, sign_off_steps, updated_at
     FROM public.company_playbooks
     WHERE org_id = $1`,
    [tenant.orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return defaultPlaybookFor(tenant);
  }

  return {
    orgId: row.org_id,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    source: "database",
  };
}

/**
 * Merge partial playbook updates with the current saved (or tier-default) playbook and persist under Forced RLS.
 */
export async function upsertCompanyPlaybookInDb(
  tx: SqlExecutor,
  tenant: Pick<TenantContext, "orgId" | "tier">,
  patch: UpdateCompanyPlaybookInput,
): Promise<CompanyPlaybook> {
  const current = await getCompanyPlaybookFromDb(tx, tenant);
  const nextSalesTargets = patch.salesTargets ?? current.salesTargets;
  const nextProductTerms = patch.productTerms ?? current.productTerms;
  const nextSignOffSteps = patch.signOffSteps ?? current.signOffSteps;

  const res = await tx.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string | Date;
  }>(
    `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets  = EXCLUDED.sales_targets,
       product_terms  = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       updated_at     = now()
     RETURNING org_id, sales_targets, product_terms, sign_off_steps, updated_at`,
    [tenant.orgId, nextSalesTargets, nextProductTerms, nextSignOffSteps],
  );

  const saved = res.rows[0];
  if (!saved) {
    throw new Error("Failed to persist company playbook.");
  }

  return {
    orgId: saved.org_id,
    salesTargets: saved.sales_targets,
    productTerms: saved.product_terms,
    signOffSteps: saved.sign_off_steps,
    updatedAt:
      saved.updated_at instanceof Date
        ? saved.updated_at.toISOString()
        : String(saved.updated_at),
    source: "database",
  };
}
