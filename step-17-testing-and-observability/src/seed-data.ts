export interface SeedCategorySpec {
  readonly id: string;
  readonly name: string;
  readonly taxRate: number;
}

export interface SeedProductSpec {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly categoryId: string;
  readonly price: number;
  readonly description: string;
}

export interface SeedDocumentSpec {
  readonly documentId: string;
  readonly title: string;
  readonly content: string;
}

export interface TenantSeedSpec {
  readonly orgId: string;
  readonly tier: "shared" | "enterprise";
  readonly categories: readonly SeedCategorySpec[];
  readonly products: readonly SeedProductSpec[];
  readonly documents: readonly SeedDocumentSpec[];
}

/**
 * Canonical catalog text representation shared between initial seeding (`scripts/embed.mjs`),
 * admin updates (`set_product_description`), and offline evals so queries and passages stay aligned.
 */
export function formatCatalogEmbeddingText(product: {
  readonly sku: string;
  readonly name: string;
  readonly description: string;
}): string {
  return `${product.sku}: ${product.name} - ${product.description}`;
}

export function buildSharedTenantSpec(orgId: string): TenantSeedSpec {
  return {
    orgId,
    tier: "shared",
    categories: [
      { id: "CAT-OIL", name: "Oils & Ghee", taxRate: 17 },
      { id: "CAT-GRAIN", name: "Grains & Staples", taxRate: 5 },
      { id: "CAT-COLD", name: "Cold-Chain Storage", taxRate: 17 },
    ],
    products: [
      {
        id: "OIL-5L",
        sku: "OIL-5L",
        name: "Cooking Oil 5L",
        categoryId: "CAT-OIL",
        price: 2550,
        description:
          "Refined Cooking Oil 5L retail canister for commercial kitchens, frying, and grocery shelves.",
      },
      {
        id: "RICE-10K",
        sku: "RICE-10K",
        name: "Basmati Rice 10kg",
        categoryId: "CAT-GRAIN",
        price: 3300,
        description:
          "Aged Export Basmati Rice 10kg sack, aromatic long grain staple for supermarkets and catering.",
      },
      {
        id: "COLD-24L",
        sku: "COLD-24L",
        name: "Insulated Cold-Chain Box 24L",
        categoryId: "CAT-COLD",
        price: 18500,
        description:
          "Insulated Cold-Chain Box 24L for keeping vaccines, insulin, and dairy chilled at 2-8C during refrigerated cold storage transport.",
      },
    ],
    documents: [
      {
        documentId: "discount-policy.md",
        title: "Commercial Discount Policy",
        content: [
          "# Commercial Discount Policy",
          "1. New accounts qualify for a maximum introductory discount of 10% on their opening purchase order.",
          "2. Repeat wholesale orders above 100,000 PKR qualify for up to 5% volume rebate approved automatically.",
          "3. Any discount exceeding 10% for new or repeat customers requires written regional sales manager sign-off and approval.",
        ].join("\n"),
      },
      {
        documentId: "returns-policy.md",
        title: "Returns & Damaged Goods Policy",
        content: [
          "# Returns & Damaged Goods Policy",
          "1. Unopened sealed cartons returned within 14 days receive a full credit note refund with zero restocking fee.",
          "2. Opened or unsealed packages are non-refundable and cannot be returned unless defective or damaged on delivery.",
          "3. Defective or leaking stock must be reported with batch photos within 48 hours of delivery for replacement.",
        ].join("\n"),
      },
      {
        documentId: "credit-and-shipping.md",
        title: "Credit Terms & Dispatch Schedule",
        content: [
          "# Credit Terms & Dispatch Schedule",
          "1. Verified wholesale buyers receive Net 15 payment terms; overdue invoices accrue a 2% monthly late fee.",
          "2. Orders confirmed before 14:00 dispatch next business day; minimum order quantity is 5 cartons per delivery.",
        ].join("\n"),
      },
    ],
  };
}

export function buildEnterpriseTenantSpec(orgId: string): TenantSeedSpec {
  return {
    orgId,
    tier: "enterprise",
    categories: [
      { id: "CAT-PACK", name: "Bulk Oil Drums", taxRate: 5 },
      { id: "CAT-BULK", name: "Bulk Grain Sacks", taxRate: 5 },
      { id: "CAT-COLD", name: "Cold-Chain Storage", taxRate: 5 },
    ],
    products: [
      {
        id: "ENT-OIL-20L",
        sku: "ENT-OIL-20L",
        name: "Commercial Oil Drum 20L",
        categoryId: "CAT-PACK",
        price: 32,
        description:
          "Commercial Cooking Oil 20L steel drum built for industrial food processors and hotel chains.",
      },
      {
        id: "ENT-RICE-25K",
        sku: "ENT-RICE-25K",
        name: "Export Basmati Sack 25kg",
        categoryId: "CAT-BULK",
        price: 44,
        description:
          "Wholesale Basmati Rice 25kg polypropylene bulk sack for hypermarkets and institutional kitchens.",
      },
      {
        id: "ENT-COOL-50L",
        sku: "ENT-COOL-50L",
        name: "Passive Cryo-Cooler Container 50L",
        categoryId: "CAT-COLD",
        price: 165,
        description:
          "Passive Cryo-Cooler Container 50L rated for keeping pharmaceutical vaccines and chilled biologics at 2-8C for 72 hours.",
      },
    ],
    documents: [
      {
        documentId: "discount-policy.md",
        title: "Enterprise Discount Policy",
        content: [
          "# Enterprise Discount Policy",
          "1. New enterprise accounts are capped at a strict 5% introductory discount on initial contracts.",
          "2. Any discount or rebate above the 5% cap requires written finance director approval prior to quoting.",
        ].join("\n"),
      },
      {
        documentId: "returns-policy.md",
        title: "Enterprise Pallet Returns Policy",
        content: [
          "# Enterprise Pallet Returns Policy",
          "1. Unopened export pallets may be returned within 7 days minus a 10% restocking fee; opened boxes are final sale.",
          "2. Transit damage claims require signed carrier inspection notes within 24 hours of receipt.",
        ].join("\n"),
      },
      {
        documentId: "credit-and-shipping.md",
        title: "Enterprise Invoice & Cold Dispatch Policy",
        content: [
          "# Enterprise Invoice & Cold Dispatch Policy",
          "1. Approved enterprise buyers settle invoices on Net 30 payment terms from dispatch date.",
          "2. Rush cold-chain air freight dispatch requires 24-hour advance notice to warehouse operations.",
        ].join("\n"),
      },
    ],
  };
}
