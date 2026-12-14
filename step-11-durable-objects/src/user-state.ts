import { DurableObject } from "cloudflare:workers";
import type { OrderStatus } from "./sales-queries.js";
import { type TenantContext, tenantObjectName } from "./tenant.js";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface RateLimitStatus {
  readonly limit: number;
  readonly windowSeconds: number;
  readonly used: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
  readonly retryAtIso: string | null;
}

export interface RateLimitCheckResult extends RateLimitStatus {
  readonly allowed: boolean;
}

export interface DraftOrderItem {
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly unitPrice: number;
  readonly quantity: number;
  readonly lineTotal: number;
}

export interface DraftOrderSnapshot {
  readonly objectName: string;
  readonly orgId: string;
  readonly userId: string;
  readonly hasDraft: boolean;
  readonly customerId: string | null;
  readonly customerName: string | null;
  readonly orderDate: string | null;
  readonly status: Exclude<OrderStatus, "cancelled">;
  readonly currency: string;
  readonly items: DraftOrderItem[];
  readonly totalUnits: number;
  readonly estimatedTotal: number;
  readonly updatedAt: string | null;
  readonly alarmScheduledAt: string | null;
  readonly rateLimit: RateLimitStatus;
}

export interface DraftOwner {
  readonly orgId: string;
  readonly userId: string;
}

export interface AddToDraftPayload {
  readonly item: {
    readonly productId: string;
    readonly sku: string;
    readonly name: string;
    readonly unitPrice: number;
    readonly quantity: number;
  };
  readonly replaceQuantity?: boolean;
  readonly customerId?: string;
  readonly customerName?: string;
  readonly orderDate?: string;
  readonly status?: Exclude<OrderStatus, "cancelled">;
  readonly currency: string;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Strongly consistent per-user Durable Object storing a short-lived draft order
 * (cleared on submit or by 24-hour idle alarm) and an exact sliding-window write rate limit.
 *
 * Named exclusively via `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) from
 * verified OAuth + D1 context, never from tool arguments.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS owner_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          org_id TEXT NOT NULL,
          user_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS draft_order (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          customer_id TEXT,
          customer_name TEXT,
          order_date TEXT,
          status TEXT NOT NULL DEFAULT 'confirmed',
          currency TEXT NOT NULL DEFAULT 'PKR',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS draft_items (
          product_id TEXT PRIMARY KEY,
          sku TEXT NOT NULL,
          name TEXT NOT NULL,
          unit_price REAL NOT NULL,
          quantity INTEGER NOT NULL CHECK (quantity > 0),
          added_order INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rate_limit_hits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          hit_at INTEGER NOT NULL
        );
      `);
    });
  }

  private assertOwner(owner: DraftOwner): string {
    const existing = this.ctx.storage.sql
      .exec<{ org_id: string; user_id: string }>(
        "SELECT org_id, user_id FROM owner_meta WHERE id = 1",
      )
      .toArray()[0];

    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO owner_meta (id, org_id, user_id) VALUES (1, ?, ?)",
        owner.orgId,
        owner.userId,
      );
    } else if (existing.org_id !== owner.orgId || existing.user_id !== owner.userId) {
      throw new Error(
        `Durable Object ownership mismatch: object belongs to org=${existing.org_id}, caller is org=${owner.orgId}.`,
      );
    }
    return `org:${owner.orgId}:user:${owner.userId}`;
  }

  private readRateLimitStatus(now = Date.now()): RateLimitStatus {
    const cutoff = now - WRITE_RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM rate_limit_hits WHERE hit_at <= ?", cutoff);
    const hits = this.ctx.storage.sql
      .exec<{ hit_at: number }>("SELECT hit_at FROM rate_limit_hits ORDER BY hit_at ASC")
      .toArray();

    const used = hits.length;
    const remaining = Math.max(0, WRITE_RATE_LIMIT_MAX - used);
    if (used >= WRITE_RATE_LIMIT_MAX) {
      const oldest = hits[0]!.hit_at;
      const retryAfterMs = Math.max(1000, oldest + WRITE_RATE_LIMIT_WINDOW_MS - now);
      return {
        limit: WRITE_RATE_LIMIT_MAX,
        windowSeconds: 60,
        used,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        retryAtIso: new Date(now + retryAfterMs).toISOString(),
      };
    }

    return {
      limit: WRITE_RATE_LIMIT_MAX,
      windowSeconds: 60,
      used,
      remaining,
      retryAfterSeconds: 0,
      retryAtIso: null,
    };
  }

  /**
   * Consume one unit of write quota under the Durable Object's single-threaded gate.
   * Two concurrent write calls cannot read a stale count or both slip past the limit of 20/minute.
   */
  async consumeWriteQuota(owner: DraftOwner): Promise<RateLimitCheckResult> {
    this.assertOwner(owner);
    const now = Date.now();
    const status = this.readRateLimitStatus(now);
    if (status.used >= WRITE_RATE_LIMIT_MAX) {
      return {
        allowed: false,
        ...status,
      };
    }

    this.ctx.storage.sql.exec("INSERT INTO rate_limit_hits (hit_at) VALUES (?)", now);
    const used = status.used + 1;
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      windowSeconds: 60,
      used,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - used),
      retryAfterSeconds: 0,
      retryAtIso: null,
    };
  }

  async viewDraft(owner: DraftOwner): Promise<DraftOrderSnapshot> {
    const objectName = this.assertOwner(owner);
    const header = this.ctx.storage.sql
      .exec<{
        customer_id: string | null;
        customer_name: string | null;
        order_date: string | null;
        status: Exclude<OrderStatus, "cancelled">;
        currency: string;
        updated_at: string;
      }>(
        "SELECT customer_id, customer_name, order_date, status, currency, updated_at FROM draft_order WHERE id = 1",
      )
      .toArray()[0];

    const itemRows = this.ctx.storage.sql
      .exec<{
        product_id: string;
        sku: string;
        name: string;
        unit_price: number;
        quantity: number;
      }>(
        "SELECT product_id, sku, name, unit_price, quantity FROM draft_items ORDER BY added_order ASC",
      )
      .toArray();

    const items: DraftOrderItem[] = itemRows.map((r) => ({
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      unitPrice: roundMoney(r.unit_price),
      quantity: r.quantity,
      lineTotal: roundMoney(r.unit_price * r.quantity),
    }));

    const totalUnits = items.reduce((sum, item) => sum + item.quantity, 0);
    const estimatedTotal = roundMoney(items.reduce((sum, item) => sum + item.lineTotal, 0));
    const alarmAt = await this.ctx.storage.getAlarm();

    return {
      objectName,
      orgId: owner.orgId,
      userId: owner.userId,
      hasDraft: items.length > 0 || Boolean(header?.customer_id),
      customerId: header?.customer_id ?? null,
      customerName: header?.customer_name ?? null,
      orderDate: header?.order_date ?? null,
      status: header?.status ?? "confirmed",
      currency: header?.currency ?? "PKR",
      items,
      totalUnits,
      estimatedTotal,
      updatedAt: header?.updated_at ?? null,
      alarmScheduledAt: alarmAt !== null ? new Date(alarmAt).toISOString() : null,
      rateLimit: this.readRateLimitStatus(),
    };
  }

  async addToDraft(owner: DraftOwner, payload: AddToDraftPayload): Promise<DraftOrderSnapshot> {
    this.assertOwner(owner);
    const nowIso = new Date().toISOString();

    const existingHeader = this.ctx.storage.sql
      .exec<{
        customer_id: string | null;
        customer_name: string | null;
        order_date: string | null;
        status: Exclude<OrderStatus, "cancelled">;
      }>("SELECT customer_id, customer_name, order_date, status FROM draft_order WHERE id = 1")
      .toArray()[0];

    const nextCustomerId = payload.customerId ?? existingHeader?.customer_id ?? null;
    const nextCustomerName =
      payload.customerName ??
      (payload.customerId && payload.customerId !== existingHeader?.customer_id
        ? null
        : existingHeader?.customer_name ?? null);
    const nextOrderDate = payload.orderDate ?? existingHeader?.order_date ?? null;
    const nextStatus = payload.status ?? existingHeader?.status ?? "confirmed";

    this.ctx.storage.sql.exec(
      `INSERT INTO draft_order (id, customer_id, customer_name, order_date, status, currency, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         customer_id = excluded.customer_id,
         customer_name = excluded.customer_name,
         order_date = excluded.order_date,
         status = excluded.status,
         currency = excluded.currency,
         updated_at = excluded.updated_at`,
      nextCustomerId,
      nextCustomerName,
      nextOrderDate,
      nextStatus,
      payload.currency,
      nowIso,
    );

    const existingItem = this.ctx.storage.sql
      .exec<{ quantity: number }>(
        "SELECT quantity FROM draft_items WHERE product_id = ?",
        payload.item.productId,
      )
      .toArray()[0];

    if (existingItem) {
      const nextQuantity = payload.replaceQuantity
        ? payload.item.quantity
        : existingItem.quantity + payload.item.quantity;
      if (nextQuantity > 100_000) {
        throw new Error(
          `Draft line quantity for "${payload.item.sku}" would exceed 100,000 units.`,
        );
      }
      this.ctx.storage.sql.exec(
        `UPDATE draft_items
         SET sku = ?, name = ?, unit_price = ?, quantity = ?
         WHERE product_id = ?`,
        payload.item.sku,
        payload.item.name,
        payload.item.unitPrice,
        nextQuantity,
        payload.item.productId,
      );
    } else {
      const currentCount =
        this.ctx.storage.sql
          .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM draft_items")
          .toArray()[0]?.cnt ?? 0;
      if (currentCount >= 25) {
        throw new Error(
          "Draft order already has 25 distinct line items (maximum per order). Submit or clear it first.",
        );
      }
      const nextOrder =
        (this.ctx.storage.sql
          .exec<{ maxOrder: number | null }>("SELECT MAX(added_order) AS maxOrder FROM draft_items")
          .toArray()[0]?.maxOrder ?? 0) + 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO draft_items (product_id, sku, name, unit_price, quantity, added_order)
         VALUES (?, ?, ?, ?, ?, ?)`,
        payload.item.productId,
        payload.item.sku,
        payload.item.name,
        payload.item.unitPrice,
        payload.item.quantity,
        nextOrder,
      );
    }

    // Reset the 24-hour idle expiration alarm on every draft modification.
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS);
    return this.viewDraft(owner);
  }

  async clearDraft(owner: DraftOwner): Promise<{ clearedItems: number; hadDraft: boolean }> {
    this.assertOwner(owner);
    const clearedItems =
      this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM draft_items")
        .toArray()[0]?.cnt ?? 0;
    const headerExists =
      (this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM draft_order")
        .toArray()[0]?.cnt ?? 0) > 0;

    this.ctx.storage.sql.exec("DELETE FROM draft_items; DELETE FROM draft_order;");
    await this.ctx.storage.deleteAlarm();
    return {
      clearedItems,
      hadDraft: clearedItems > 0 || headerExists,
    };
  }

  /**
   * Fired after 24 hours with no draft mutations. Idle objects are evicted from
   * memory by Cloudflare and transparently woken from SQLite only when the alarm triggers.
   */
  async alarm(): Promise<void> {
    const cutoff = Date.now() - WRITE_RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec(
      "DELETE FROM draft_items; DELETE FROM draft_order; DELETE FROM rate_limit_hits WHERE hit_at <= ?",
      cutoff,
    );
  }
}

/**
 * Derive the signed-in caller's `UserState` stub strictly from verified `orgId` and
 * `userId` (`org:<orgId>:user:<userId>`), never from model-supplied arguments.
 */
export function getUserStateStub(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): {
  readonly objectName: string;
  readonly stub: DurableObjectStub<UserState>;
} {
  const objectName = tenantObjectName(tenant);
  // Worker name in cloudflare.config.ts yields unparameterized DurableObjectNamespace; narrow cleanly to UserState RPC stub.
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  return {
    objectName,
    stub: namespace.getByName(objectName),
  };
}
