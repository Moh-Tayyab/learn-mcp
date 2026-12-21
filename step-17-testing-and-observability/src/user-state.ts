import { DurableObject } from "cloudflare:workers";
import {
  type DomainEventName,
  type EventFilterArguments,
  SECRET_ROTATION_GRACE_MS,
  clampSubscriptionTtlMs,
  generateWebhookMessageId,
} from "./event-constants.js";
import type { OrderStatus } from "./sales-queries.js";
import { sanitizeUntrustedText } from "./security.js";
import { type TenantContext, tenantObjectName } from "./tenant.js";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_WEBHOOK_SUBSCRIPTIONS = 20;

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
  readonly note: string | null;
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
  readonly note?: string;
  readonly currency: string;
}

export interface UpsertWebhookSubscriptionInput {
  readonly subId?: string;
  readonly eventName: DomainEventName;
  readonly arguments: EventFilterArguments;
  readonly callbackUrl: string;
  readonly secret: string;
  readonly ttlMs?: number;
}

export interface PublicWebhookSubscription {
  readonly subId: string;
  readonly eventName: DomainEventName;
  readonly arguments: EventFilterArguments;
  readonly callbackUrl: string;
  readonly ttlMs: number;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly lastCursor: string | null;
  readonly lastDeliveryAt: string | null;
  readonly lastError: string | null;
  readonly active: boolean;
}

export interface ThresholdNotificationRecord {
  readonly month: string;
  readonly thresholdAmount: number;
  readonly lastNotifiedTotal: number;
  readonly eventId: string;
  readonly notifiedAt: string;
}

export interface UserEventStateSnapshot {
  readonly objectName: string;
  readonly subscriptions: PublicWebhookSubscription[];
  readonly thresholdNotifications: ThresholdNotificationRecord[];
  readonly deliveredCount: number;
}

export interface ClaimWebhookDeliveryResult {
  readonly shouldDeliver: boolean;
  readonly alreadyDelivered: boolean;
  readonly expired: boolean;
  readonly webhookId: string | null;
  readonly subscription: {
    readonly callbackUrl: string;
    readonly secret: string;
    readonly prevSecret: string | null;
    readonly prevSecretExpiresAtMs: number | null;
  } | null;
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
          note TEXT,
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
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          sub_id TEXT PRIMARY KEY,
          event_name TEXT NOT NULL,
          arguments_json TEXT NOT NULL DEFAULT '{}',
          callback_url TEXT NOT NULL,
          secret TEXT NOT NULL,
          prev_secret TEXT,
          prev_secret_expires_at_ms INTEGER,
          ttl_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          last_cursor TEXT,
          verified INTEGER NOT NULL DEFAULT 1,
          active INTEGER NOT NULL DEFAULT 1,
          last_error TEXT,
          last_delivery_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS delivered_events (
          sub_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          webhook_id TEXT NOT NULL,
          cursor TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'sent',
          claimed_at_ms INTEGER NOT NULL,
          delivered_at TEXT NOT NULL,
          PRIMARY KEY (sub_id, event_id)
        );
        CREATE TABLE IF NOT EXISTS threshold_notifications (
          month TEXT PRIMARY KEY,
          threshold_amount REAL NOT NULL,
          last_notified_total REAL NOT NULL,
          event_id TEXT NOT NULL,
          notified_at TEXT NOT NULL
        );
      `);
      const draftCols = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(draft_order)")
        .toArray()
        .map((c) => c.name);
      if (!draftCols.includes("note")) {
        this.ctx.storage.sql.exec("ALTER TABLE draft_order ADD COLUMN note TEXT");
      }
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
        note: string | null;
        currency: string;
        updated_at: string;
      }>(
        "SELECT customer_id, customer_name, order_date, status, note, currency, updated_at FROM draft_order WHERE id = 1",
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
      note: header?.note ?? null,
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
        note: string | null;
      }>("SELECT customer_id, customer_name, order_date, status, note FROM draft_order WHERE id = 1")
      .toArray()[0];

    const nextCustomerId = payload.customerId ?? existingHeader?.customer_id ?? null;
    const nextCustomerName =
      payload.customerName ??
      (payload.customerId && payload.customerId !== existingHeader?.customer_id
        ? null
        : existingHeader?.customer_name ?? null);
    const nextOrderDate = payload.orderDate ?? existingHeader?.order_date ?? null;
    const nextStatus = payload.status ?? existingHeader?.status ?? "confirmed";
    const nextNote =
      payload.note !== undefined
        ? sanitizeUntrustedText(payload.note, 300, { allowNewlines: false })
        : (existingHeader?.note ?? null);

    this.ctx.storage.sql.exec(
      `INSERT INTO draft_order (id, customer_id, customer_name, order_date, status, note, currency, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         customer_id = excluded.customer_id,
         customer_name = excluded.customer_name,
         order_date = excluded.order_date,
         status = excluded.status,
         note = excluded.note,
         currency = excluded.currency,
         updated_at = excluded.updated_at`,
      nextCustomerId,
      nextCustomerName,
      nextOrderDate,
      nextStatus,
      nextNote,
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

  async upsertWebhookSubscription(
    owner: DraftOwner,
    input: UpsertWebhookSubscriptionInput,
  ): Promise<PublicWebhookSubscription & { created: boolean }> {
    this.assertOwner(owner);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const ttlMs = clampSubscriptionTtlMs(input.ttlMs);
    const expiresAtMs = now + ttlMs;
    const subId = input.subId?.trim() || `sub_${crypto.randomUUID().replace(/-/g, "")}`;

    const existing = this.ctx.storage.sql
      .exec<{
        sub_id: string;
        secret: string;
        last_cursor: string | null;
        last_delivery_at: string | null;
      }>(
        "SELECT sub_id, secret, last_cursor, last_delivery_at FROM event_subscriptions WHERE sub_id = ?",
        subId,
      )
      .toArray()[0];

    if (!existing) {
      const activeCount =
        this.ctx.storage.sql
          .exec<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM event_subscriptions WHERE active = 1 AND expires_at_ms > ?",
            now,
          )
          .toArray()[0]?.cnt ?? 0;
      if (activeCount >= MAX_ACTIVE_WEBHOOK_SUBSCRIPTIONS) {
        throw new Error(
          `Webhook subscription limit exceeded (maximum ${MAX_ACTIVE_WEBHOOK_SUBSCRIPTIONS} active subscriptions per user). Unsubscribe unused endpoints first.`,
        );
      }
    }

    const prevSecret =
      existing && existing.secret !== input.secret ? existing.secret : null;
    const prevSecretExpiresAtMs = prevSecret ? now + SECRET_ROTATION_GRACE_MS : null;
    const argsJson = JSON.stringify(input.arguments ?? {});

    if (existing) {
      this.ctx.storage.sql.exec(
        `UPDATE event_subscriptions
         SET event_name = ?,
             arguments_json = ?,
             callback_url = ?,
             secret = ?,
             prev_secret = COALESCE(?, prev_secret),
             prev_secret_expires_at_ms = COALESCE(?, prev_secret_expires_at_ms),
             ttl_ms = ?,
             expires_at_ms = ?,
             verified = 1,
             active = 1,
             last_error = NULL,
             updated_at = ?
         WHERE sub_id = ?`,
        input.eventName,
        argsJson,
        input.callbackUrl,
        input.secret,
        prevSecret,
        prevSecretExpiresAtMs,
        ttlMs,
        expiresAtMs,
        nowIso,
        subId,
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO event_subscriptions (
           sub_id, event_name, arguments_json, callback_url, secret,
           prev_secret, prev_secret_expires_at_ms, ttl_ms, expires_at_ms,
           verified, active, updated_at
         ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1, 1, ?)`,
        subId,
        input.eventName,
        argsJson,
        input.callbackUrl,
        input.secret,
        ttlMs,
        expiresAtMs,
        nowIso,
      );
    }

    return {
      subId,
      eventName: input.eventName,
      arguments: input.arguments ?? {},
      callbackUrl: input.callbackUrl,
      ttlMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      lastCursor: existing?.last_cursor ?? null,
      lastDeliveryAt: existing?.last_delivery_at ?? null,
      lastError: null,
      active: true,
      created: !existing,
    };
  }

  async removeWebhookSubscription(
    owner: DraftOwner,
    subId: string,
  ): Promise<{ removed: boolean; subId: string }> {
    this.assertOwner(owner);
    const existing = this.ctx.storage.sql
      .exec<{ sub_id: string }>("SELECT sub_id FROM event_subscriptions WHERE sub_id = ?", subId)
      .toArray()[0];
    if (!existing) {
      return { removed: false, subId };
    }
    this.ctx.storage.sql.exec(
      "UPDATE event_subscriptions SET active = 0, updated_at = ? WHERE sub_id = ?",
      new Date().toISOString(),
      subId,
    );
    return { removed: true, subId };
  }

  async claimWebhookDelivery(
    owner: DraftOwner,
    params: { subId: string; eventId: string; cursor: string },
  ): Promise<ClaimWebhookDeliveryResult> {
    this.assertOwner(owner);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const prior = this.ctx.storage.sql
      .exec<{ status: string; claimed_at_ms: number; webhook_id: string }>(
        "SELECT status, claimed_at_ms, webhook_id FROM delivered_events WHERE sub_id = ? AND event_id = ?",
        params.subId,
        params.eventId,
      )
      .toArray()[0];

    if (prior) {
      if (
        prior.status === "sent" ||
        prior.status === "failed" ||
        (prior.status === "sending" && now - prior.claimed_at_ms < 30_000)
      ) {
        return {
          shouldDeliver: false,
          alreadyDelivered: true,
          expired: false,
          webhookId: prior.webhook_id,
          subscription: null,
        };
      }
      // Keep the same webhook_id across retry attempts per SEP-3415, refreshing timestamp/signature.
      const subForRetry = this.ctx.storage.sql
        .exec<{
          callback_url: string;
          secret: string;
          prev_secret: string | null;
          prev_secret_expires_at_ms: number | null;
          expires_at_ms: number;
          active: number;
        }>(
          `SELECT callback_url, secret, prev_secret, prev_secret_expires_at_ms, expires_at_ms, active
           FROM event_subscriptions
           WHERE sub_id = ?`,
          params.subId,
        )
        .toArray()[0];
      if (!subForRetry || subForRetry.active === 0 || subForRetry.expires_at_ms <= now) {
        return {
          shouldDeliver: false,
          alreadyDelivered: false,
          expired: Boolean(subForRetry && subForRetry.expires_at_ms <= now),
          webhookId: null,
          subscription: null,
        };
      }
      this.ctx.storage.sql.exec(
        "UPDATE delivered_events SET status = 'sending', claimed_at_ms = ? WHERE sub_id = ? AND event_id = ?",
        now,
        params.subId,
        params.eventId,
      );
      return {
        shouldDeliver: true,
        alreadyDelivered: false,
        expired: false,
        webhookId: prior.webhook_id,
        subscription: {
          callbackUrl: subForRetry.callback_url,
          secret: subForRetry.secret,
          prevSecret: subForRetry.prev_secret,
          prevSecretExpiresAtMs: subForRetry.prev_secret_expires_at_ms,
        },
      };
    }

    const sub = this.ctx.storage.sql
      .exec<{
        callback_url: string;
        secret: string;
        prev_secret: string | null;
        prev_secret_expires_at_ms: number | null;
        expires_at_ms: number;
        active: number;
      }>(
        `SELECT callback_url, secret, prev_secret, prev_secret_expires_at_ms, expires_at_ms, active
         FROM event_subscriptions
         WHERE sub_id = ?`,
        params.subId,
      )
      .toArray()[0];

    if (!sub || sub.active === 0) {
      return {
        shouldDeliver: false,
        alreadyDelivered: false,
        expired: false,
        webhookId: null,
        subscription: null,
      };
    }

    if (sub.expires_at_ms <= now) {
      this.ctx.storage.sql.exec(
        "UPDATE event_subscriptions SET active = 0, last_error = ?, updated_at = ? WHERE sub_id = ?",
        "Subscription TTL expired",
        nowIso,
        params.subId,
      );
      return {
        shouldDeliver: false,
        alreadyDelivered: false,
        expired: true,
        webhookId: null,
        subscription: null,
      };
    }

    const webhookId = generateWebhookMessageId();
    this.ctx.storage.sql.exec(
      `INSERT INTO delivered_events (sub_id, event_id, webhook_id, cursor, status, claimed_at_ms, delivered_at)
       VALUES (?, ?, ?, ?, 'sending', ?, ?)`,
      params.subId,
      params.eventId,
      webhookId,
      params.cursor,
      now,
      nowIso,
    );

    return {
      shouldDeliver: true,
      alreadyDelivered: false,
      expired: false,
      webhookId,
      subscription: {
        callbackUrl: sub.callback_url,
        secret: sub.secret,
        prevSecret: sub.prev_secret,
        prevSecretExpiresAtMs: sub.prev_secret_expires_at_ms,
      },
    };
  }

  async markWebhookDeliveryResult(
    owner: DraftOwner,
    params: {
      subId: string;
      eventId: string;
      cursor: string;
      ok: boolean;
      errorMessage?: string;
      allowRetry?: boolean;
      deactivate?: boolean;
    },
  ): Promise<void> {
    this.assertOwner(owner);
    const nowIso = new Date().toISOString();

    if (params.ok) {
      this.ctx.storage.sql.exec(
        `UPDATE delivered_events SET status = 'sent', delivered_at = ? WHERE sub_id = ? AND event_id = ?`,
        nowIso,
        params.subId,
        params.eventId,
      );
      this.ctx.storage.sql.exec(
        `UPDATE event_subscriptions
         SET last_cursor = ?, last_delivery_at = ?, last_error = NULL, updated_at = ?
         WHERE sub_id = ?`,
        params.cursor,
        nowIso,
        nowIso,
        params.subId,
      );
      return;
    }

    this.ctx.storage.sql.exec(
      `UPDATE delivered_events SET status = ?, delivered_at = ? WHERE sub_id = ? AND event_id = ?`,
      params.allowRetry ? "retry_pending" : "failed",
      nowIso,
      params.subId,
      params.eventId,
    );

    this.ctx.storage.sql.exec(
      `UPDATE event_subscriptions
       SET active = CASE WHEN ? = 1 THEN 0 ELSE active END,
           last_error = ?,
           updated_at = ?
       WHERE sub_id = ?`,
      params.deactivate ? 1 : 0,
      params.errorMessage ?? "Webhook delivery failed",
      nowIso,
      params.subId,
    );
  }

  async getSubscriptionSigningForTermination(
    owner: DraftOwner,
    subId: string,
  ): Promise<{ callbackUrl: string; secret: string } | null> {
    this.assertOwner(owner);
    const row = this.ctx.storage.sql
      .exec<{ callback_url: string; secret: string; active: number }>(
        "SELECT callback_url, secret, active FROM event_subscriptions WHERE sub_id = ?",
        subId,
      )
      .toArray()[0];
    if (!row || row.active === 0) return null;
    this.ctx.storage.sql.exec(
      "UPDATE event_subscriptions SET active = 0, last_error = ?, updated_at = ? WHERE sub_id = ?",
      "Caller company membership revoked (-32024 terminated)",
      new Date().toISOString(),
      subId,
    );
    return {
      callbackUrl: row.callback_url,
      secret: row.secret,
    };
  }

  async recordThresholdIfCrossed(
    owner: DraftOwner,
    params: {
      month: string;
      threshold: number;
      totalRevenue: number;
      eventId: string;
    },
  ): Promise<{ shouldNotify: boolean; existingEventId: string | null }> {
    this.assertOwner(owner);
    const existing = this.ctx.storage.sql
      .exec<{ threshold_amount: number; event_id: string }>(
        "SELECT threshold_amount, event_id FROM threshold_notifications WHERE month = ?",
        params.month,
      )
      .toArray()[0];

    if (existing && (existing.event_id === params.eventId || existing.threshold_amount >= params.threshold)) {
      return {
        shouldNotify: false,
        existingEventId: existing.event_id,
      };
    }

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO threshold_notifications (
         month, threshold_amount, last_notified_total, event_id, notified_at
       ) VALUES (?, ?, ?, ?, ?)`,
      params.month,
      params.threshold,
      params.totalRevenue,
      params.eventId,
      new Date().toISOString(),
    );

    return {
      shouldNotify: true,
      existingEventId: null,
    };
  }

  async listUserEventState(owner: DraftOwner): Promise<UserEventStateSnapshot> {
    const objectName = this.assertOwner(owner);
    const now = Date.now();
    const subs = this.ctx.storage.sql
      .exec<{
        sub_id: string;
        event_name: string;
        arguments_json: string;
        callback_url: string;
        ttl_ms: number;
        expires_at_ms: number;
        last_cursor: string | null;
        last_delivery_at: string | null;
        last_error: string | null;
        active: number;
      }>(
        `SELECT sub_id, event_name, arguments_json, callback_url, ttl_ms, expires_at_ms,
                last_cursor, last_delivery_at, last_error, active
         FROM event_subscriptions
         WHERE active = 1 AND expires_at_ms > ?
         ORDER BY updated_at DESC`,
        now,
      )
      .toArray()
      .map((row) => ({
        subId: row.sub_id,
        eventName: row.event_name as DomainEventName,
        arguments: JSON.parse(row.arguments_json || "{}") as EventFilterArguments,
        callbackUrl: row.callback_url,
        ttlMs: row.ttl_ms,
        expiresAt: new Date(row.expires_at_ms).toISOString(),
        expiresAtMs: row.expires_at_ms,
        lastCursor: row.last_cursor,
        lastDeliveryAt: row.last_delivery_at,
        lastError: row.last_error,
        active: row.active === 1,
      }));

    const thresholdNotifications = this.ctx.storage.sql
      .exec<{
        month: string;
        threshold_amount: number;
        last_notified_total: number;
        event_id: string;
        notified_at: string;
      }>(
        `SELECT month, threshold_amount, last_notified_total, event_id, notified_at
         FROM threshold_notifications
         ORDER BY month DESC`,
      )
      .toArray()
      .map((row) => ({
        month: row.month,
        thresholdAmount: row.threshold_amount,
        lastNotifiedTotal: row.last_notified_total,
        eventId: row.event_id,
        notifiedAt: row.notified_at,
      }));

    const deliveredCount =
      this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM delivered_events WHERE status = 'sent'")
        .toArray()[0]?.cnt ?? 0;

    return {
      objectName,
      subscriptions: subs,
      thresholdNotifications,
      deliveredCount,
    };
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
