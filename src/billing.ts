import type { Env } from "./index";
import { HttpError } from "./accounts";
import { countryOf, track } from "./analytics";

/**
 * Billing: one Stripe subscription per workspace, $99/month for unlimited people and agents.
 * A new workspace gets a 14-day trial without a card. When the trial is over and there's no
 * paying subscription, the workspace turns read-only: everyone can still open, read and export
 * its files, nobody (people or agents) can change them. Owners subscribe through Stripe Checkout
 * and manage the card, invoices and cancellation in Stripe's customer portal. Stripe tells us
 * what happened through the webhook at /api/stripe/webhook; nothing else changes the billing columns.
 */

const API = "https://api.stripe.com/v1";
const LIVE = new Set(["active", "trialing", "past_due"]);
/** Checkout needs a trial to end at least 48 hours out; a shorter one isn't worth carrying over. */
const MIN_TRIAL_CARRY_MS = 49 * 3_600_000;
const SIGNATURE_TOLERANCE_S = 300;

export interface BillingRow {
  id: string;
  status: string;
  trial_ends_at: number | null;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  period_end?: number | null;
  cancel_at?: number | null;
}

/** A subscription that never got paid for doesn't count: the trial still decides. */
const subscribed = (w: BillingRow) => !!w.stripe_subscription_id && w.status !== "incomplete" && w.status !== "incomplete_expired";

/** Whether nobody can change the workspace's files: the trial is over and nothing's paying for it. */
export function isReadOnly(w: BillingRow, now = Date.now()) {
  if (subscribed(w)) return !LIVE.has(w.status);
  return !(w.trial_ends_at && now < w.trial_ends_at);
}

export type BillingState = "trial" | "active" | "past_due" | "canceling" | "ended";

/** What the settings and files pages show. */
export function billingInfo(w: BillingRow) {
  const readOnly = isReadOnly(w);
  let state: BillingState;
  if (!subscribed(w)) state = readOnly ? "ended" : "trial";
  else if (readOnly) state = "ended";
  else if (w.status === "past_due") state = "past_due";
  else if (w.cancel_at) state = "canceling";
  else state = w.status === "trialing" ? "trial" : "active";
  return {
    state,
    readOnly,
    subscribed: subscribed(w) && !readOnly,
    hasCustomer: !!w.stripe_customer_id,
    trialEndsAt: w.trial_ends_at,
    periodEnd: w.period_end ?? null,
    cancelAt: w.cancel_at ?? null,
    price: "$99/month",
  };
}

export const READ_ONLY_MESSAGE = "This workspace is read-only: its trial or subscription has ended. An owner can subscribe in the workspace's settings.";

// ---------- Stripe API ----------

function configured(env: Env) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_ID) throw new HttpError(503, "Billing isn't set up yet.");
  return { key: env.STRIPE_SECRET_KEY, price: env.STRIPE_PRICE_ID };
}

async function stripe<T>(key: string, path: string, params: Record<string, string | undefined>): Promise<T> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, v);
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = (await res.json()) as any;
  if (!res.ok) {
    console.error("stripe", path, res.status, data?.error?.message);
    throw new HttpError(502, "Stripe didn't accept that. Try again in a minute.");
  }
  return data as T;
}

/** Stripe Checkout for the workspace's subscription. Days left on the free trial carry over. */
export async function startCheckout(request: Request, env: Env, ctx: ExecutionContext, url: URL, email: string, w: BillingRow & { slug: string }) {
  if (subscribed(w) && !isReadOnly(w)) throw new HttpError(409, "This workspace already has a subscription. Manage it from Billing.");
  const { key, price } = configured(env);
  const now = Date.now();
  const trialEnd = !w.stripe_subscription_id && w.trial_ends_at && w.trial_ends_at - now > MIN_TRIAL_CARRY_MS ? Math.floor(w.trial_ends_at / 1000) : undefined;
  const settings = `${url.origin}/w/${w.slug}/settings`;
  const session = await stripe<{ url: string }>(key, "/checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    customer: w.stripe_customer_id ?? undefined,
    customer_email: w.stripe_customer_id ? undefined : email,
    client_reference_id: w.id,
    "metadata[workspace_id]": w.id,
    "subscription_data[metadata][workspace_id]": w.id,
    "subscription_data[trial_end]": trialEnd ? String(trialEnd) : undefined,
    allow_promotion_codes: "true",
    success_url: `${settings}?billing=done`,
    cancel_url: settings,
  });
  ctx.waitUntil(track(env, { event: "account", name: "checkout-start", country: countryOf(request) }));
  return { url: session.url };
}

/** Stripe's customer portal: the card, invoices and cancelling. */
export async function openPortal(env: Env, url: URL, w: BillingRow & { slug: string }) {
  const { key } = configured(env);
  if (!w.stripe_customer_id) throw new HttpError(400, "This workspace hasn't subscribed yet.");
  const session = await stripe<{ url: string }>(key, "/billing_portal/sessions", {
    customer: w.stripe_customer_id,
    return_url: `${url.origin}/w/${w.slug}/settings`,
  });
  return { url: session.url };
}

// ---------- webhook ----------

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Stripe-Signature: t=<seconds>,v1=<hex hmac of "t.body">[,v1=...]. Throws unless one v1 matches and t is recent. */
export async function verifyStripeSignature(payload: string, header: string, secret: string, now = Date.now()) {
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !signatures.length) throw new HttpError(400, "Bad signature.");
  if (Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_S) throw new HttpError(400, "Signature too old.");
  const hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${t}.${payload}`)));
  const same = (a: string, b: string) => a.length === b.length && [...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
  if (!signatures.some((s) => same(s, expected))) throw new HttpError(400, "Bad signature.");
}

const ms = (s: unknown) => (typeof s === "number" && s > 0 ? s * 1000 : null);

/** POST /api/stripe/webhook */
export async function stripeWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const ok = () => new Response(JSON.stringify({ received: true }), { headers: { "Content-Type": "application/json" } });
  try {
    if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, "Billing isn't set up yet.");
    const payload = await request.text();
    await verifyStripeSignature(payload, request.headers.get("Stripe-Signature") ?? "", env.STRIPE_WEBHOOK_SECRET);
    const event = JSON.parse(payload) as { type: string; created: number; data: { object: any } };
    const obj = event.data.object;

    if (event.type === "checkout.session.completed" && obj.mode === "subscription") {
      const id = obj.client_reference_id ?? obj.metadata?.workspace_id;
      if (!id) return ok();
      // status arrives with the subscription's own events; until then 'trialing' keeps it writable
      await env.DB.prepare(
        "UPDATE workspaces SET stripe_customer_id = ?, stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE id = ?",
      )
        .bind(obj.customer, obj.subscription, id)
        .run();
      ctx.waitUntil(track(env, { event: "account", name: "checkout-done", country: countryOf(request) }));
      return ok();
    }

    if (/^customer\.subscription\.(created|updated|deleted|paused|resumed)$/.test(event.type)) {
      let id: string | null = obj.metadata?.workspace_id ?? null;
      if (!id && obj.customer) id = (await env.DB.prepare("SELECT id FROM workspaces WHERE stripe_customer_id = ?").bind(obj.customer).first<{ id: string }>())?.id ?? null;
      if (!id) {
        console.warn("stripe subscription event for no workspace", obj.id);
        return ok();
      }
      const periodEnd = ms(obj.items?.data?.[0]?.current_period_end ?? obj.current_period_end);
      const cancelAt = ms(obj.cancel_at) ?? (obj.cancel_at_period_end ? periodEnd : null);
      // events can arrive out of order: only apply one at least as new as the last
      const res = await env.DB.prepare(
        `UPDATE workspaces SET status = ?, stripe_subscription_id = ?, stripe_customer_id = COALESCE(?, stripe_customer_id),
           period_end = ?, cancel_at = ?, trial_ends_at = COALESCE(?, trial_ends_at), billing_event_at = ?
         WHERE id = ? AND (billing_event_at IS NULL OR billing_event_at <= ?)`,
      )
        .bind(obj.status, obj.id, obj.customer ?? null, periodEnd, event.type.endsWith("deleted") ? null : cancelAt, ms(obj.trial_end), event.created, id, event.created)
        .run();
      if (res.meta.changes) ctx.waitUntil(track(env, { event: "account", name: "subscription", detail: obj.status, country: countryOf(request) }));
      return ok();
    }
    return ok();
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error("stripe webhook", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "error" }), { status, headers: { "Content-Type": "application/json" } });
  }
}
