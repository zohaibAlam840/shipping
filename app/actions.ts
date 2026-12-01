"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { supabaseAdmin } from "@/lib/supabase";
import { getSessionUser } from "@/lib/auth";
import { createSupabaseServer } from "@/lib/supabase-server";
import { requireActor, isActorError } from "@/lib/roles";
import { logAudit, recordEvent } from "@/lib/ledger";
import { getOrderByCode } from "@/lib/db";
import { getPublicTracking, type PublicTracking } from "@/lib/tracking";
import { sendOrderCreatedEmail, sendStatusEmail } from "@/lib/email";
import {
  HOME_COLLECTION_FEE,
  isCustomQuoteBand,
  volumetricWeight,
  chargeableWeight,
  bandForWeight,
  type Country,
  type DeliveryOption,
  type Order,
  type OrderStatus,
  type ParcelCategory,
  type PaymentStatus,
} from "@/lib/data";

// SN-TRK-01 — the public tracking code must not be guessable. The order
// number stays sequential (YNM-2026-0004) as the internal/partner reference;
// the tracking number is random, so one customer's code reveals nothing about
// anyone else's parcel. Ambiguous characters (I, O, 0, 1) are left out.
const TRACK_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newTrackingNumber(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let code = "";
  for (const b of bytes) code += TRACK_ALPHABET[b % TRACK_ALPHABET.length];
  return `YMT-${code}`;
}

/** Uniform result for mutating actions: `{ ok }` on success, `{ error }` on refusal. */
export type ActionResult = { ok?: boolean; error?: string };

export interface CreateOrderInput {
  origin: Country;
  destination: Country;
  delivery: DeliveryOption;
  category?: ParcelCategory;
  recipient: { name: string; phone: string; address: string };
  parcel: {
    actualWeight: number;
    length: number;
    width: number;
    height: number;
    description: string;
    declaredValue: number;
  };
  dropoffPoint?: string;
}

export async function createOrder(input: CreateOrderInput) {
  const user = await getSessionUser();
  if (!user) return { error: "Veuillez vous connecter pour réserver un envoi." };

  const db = supabaseAdmin();

  // Compute the chargeable weight server-side, then derive the pricing band —
  // so the price can't be tampered with from the client.
  const volumetric = volumetricWeight(input.parcel.length, input.parcel.width, input.parcel.height);
  const chargeable = chargeableWeight(input.parcel.actualWeight, volumetric);
  const band = bandForWeight(chargeable);
  const dimensions = `${input.parcel.length}×${input.parcel.width}×${input.parcel.height} cm`;
  const customQuote = isCustomQuoteBand(band);

  // Parcels above 25 kg have no grid price: store the order with total 0 ("à
  // devis") so the team can quote it manually and contact the customer.
  // Otherwise take the authoritative price from the DB, not from the client.
  let total = 0;
  if (!customQuote) {
    const { data: rule, error: ruleErr } = await db
      .from("pricing_rules")
      .select("base_price")
      .eq("origin", input.origin)
      .eq("destination", input.destination)
      .eq("band", band)
      .single();
    if (ruleErr || !rule) return { error: "Aucun tarif trouvé pour ce trajet." };

    const optionsFee = input.delivery === "Home collection" ? HOME_COLLECTION_FEE : 0;
    total = Math.round((Number(rule.base_price) + optionsFee) * 100) / 100;
  }

  // Sequential YonelMa parcel reference: YNM-2026-0001, 0002, …
  // One reference is used as both the order number and the tracking number,
  // so it's the single code shared with E-Logik / TAF / PAPS and the customer.
  const year = new Date().getFullYear();
  const prefix = `YNM-${year}-`;
  const { data: last } = await db
    .from("orders")
    .select("order_number")
    .like("order_number", `${prefix}%`)
    .order("order_number", { ascending: false })
    .limit(1)
    .maybeSingle();
  let seq = last?.order_number
    ? parseInt(String(last.order_number).slice(prefix.length), 10) + 1
    : 1;

  // Retry on the (unlikely) chance of a concurrent collision.
  // Optional columns (dropoff_point, parcel_category, chargeable_weight) are
  // included only if present; we gracefully fall back if they haven't been
  // added to the table yet (see supabase/migration-extra-columns.sql).
  let includeExtras = true;

  for (let attempt = 0; attempt < 6; attempt++) {
    const reference = `${prefix}${String(seq).padStart(4, "0")}`;
    const tracking = newTrackingNumber();
    const row: Record<string, unknown> = {
      order_number: reference,
      tracking_number: tracking,
      customer_name: user.name,
      customer_email: user.email,
      origin: input.origin,
      destination: input.destination,
      band,
      delivery: input.delivery,
      insurance: false,
      recipient_name: input.recipient.name,
      recipient_phone: input.recipient.phone,
      recipient_address: input.recipient.address,
      parcel_weight: input.parcel.actualWeight,
      parcel_description: input.parcel.description,
      parcel_declared_value: input.parcel.declaredValue,
      parcel_dimensions: dimensions,
      total,
    };
    if (includeExtras) {
      if (input.dropoffPoint) row.dropoff_point = input.dropoffPoint;
      if (input.category) row.parcel_category = input.category;
      row.chargeable_weight = chargeable;
      // INT-01: the route drives which screens, statuses and rules apply.
      row.route_type =
        input.origin === "France" && input.destination === "Senegal"
          ? "FR_SN"
          : input.origin === "Senegal" && input.destination === "France"
            ? "SN_FR"
            : "SN_SN";
    }

    const { data: created, error } = await db
      .from("orders")
      .insert(row)
      .select("id")
      .single();

    if (!error && created) {
      await db.from("status_log").insert({
        order_id: created.id,
        status: "Order Created",
        by_who: user.name,
        note: customQuote ? "Devis personnalisé demandé (colis > 25 kg)" : null,
      });
      // Custody ledger (SN-SCAN-03): the booking is a 'declared' event by the
      // customer themselves, not a scan.
      void recordEvent({
        actor: { userId: user.id, name: user.name, role: "customer", isStaff: false },
        eventType: "order.created",
        orderId: created.id as string,
        resultingStatus: "Order Created",
        source: "declared",
      });
      void sendOrderCreatedEmail(user.email, user.name, tracking);
      revalidatePath("/dashboard");
      revalidatePath("/shipments");
      revalidatePath("/admin");
      return {
        id: created.id as string,
        orderNumber: reference,
        trackingNumber: tracking,
        total,
      };
    }
    // Reference already taken (concurrent booking) → try the next number.
    if (error && error.code === "23505") {
      seq++;
      continue;
    }
    // Optional column not added yet → retry without the extras (same number).
    if (
      error &&
      (error.code === "PGRST204" ||
        /dropoff_point|parcel_category|chargeable_weight|route_type/.test(error.message))
    ) {
      includeExtras = false;
      continue;
    }
    if (error) return { error: error.message };
  }
  return { error: "Impossible de générer une référence unique — réessayez." };
}

export async function updateOrderAdmin(
  id: string,
  patch: {
    status: OrderStatus;
    payment: PaymentStatus;
    partner: string | null;
    total?: number;
    note?: string;
  },
): Promise<ActionResult> {
  const actor = await requireActor(["admin", "support"]);
  if (isActorError(actor)) return actor;

  const db = supabaseAdmin();
  const { data: before, error: readErr } = await db
    .from("orders")
    .select("status, payment, total, partner, customer_email, customer_name, order_number")
    .eq("id", id)
    .single();
  if (readErr) return { error: readErr.message };

  const update: Record<string, unknown> = {
    status: patch.status,
    payment: patch.payment,
    partner: patch.partner || null,
  };
  // Allow setting/adjusting the price (e.g. quoting a >25 kg custom order).
  if (typeof patch.total === "number" && patch.total >= 0) {
    update.total = Math.round(patch.total * 100) / 100;
  }

  const { error } = await db.from("orders").update(update).eq("id", id);
  if (error) return { error: error.message };

  if (before.status !== patch.status || patch.note) {
    await db.from("status_log").insert({
      order_id: id,
      status: patch.status,
      by_who: actor.name,
      note: patch.note || null,
    });
    // SN-TRK-03: an admin update is a MANUAL declaration, never a scan, and
    // it stays distinguishable from scanned events for ever.
    void recordEvent({
      actor,
      eventType: "order.status_change",
      orderId: id,
      resultingStatus: patch.status,
      source: "manual",
      reason: patch.note || undefined,
    });
  }
  // §3: sensitive actions must be logged, with before/after values.
  void logAudit({
    actor,
    action: "order.update",
    targetTable: "orders",
    targetId: id,
    before: {
      status: before.status,
      payment: before.payment,
      total: before.total,
      partner: before.partner,
    },
    after: update,
    reason: patch.note || undefined,
  });
  if (before.status !== patch.status) {
    void sendStatusEmail(before.customer_email, before.customer_name, before.order_number, patch.status);
  }
  revalidatePath("/admin");
  revalidatePath(`/admin/orders/${id}`);
  revalidatePath(`/shipments/${id}`);
  return { ok: true };
}

/**
 * Advance a shipment's status.
 *
 * The actor is resolved from the authenticated session on the server. It used
 * to be passed in from the client as a plain string, which made every
 * tracking event forgeable — SN-SCAN-03 requires the authenticated user and
 * role on each event, so the parameter is gone.
 */
export async function advanceStatus(id: string, next: OrderStatus): Promise<ActionResult> {
  const actor = await requireActor(["driver", "support", "admin"]);
  if (isActorError(actor)) return actor;

  const db = supabaseAdmin();
  const { data: before } = await db.from("orders").select("status").eq("id", id).single();

  const { error } = await db.from("orders").update({ status: next }).eq("id", id);
  if (error) return { error: error.message };
  await db.from("status_log").insert({ order_id: id, status: next, by_who: actor.name });
  void recordEvent({
    actor,
    eventType: "order.status_change",
    orderId: id,
    resultingStatus: next,
    source: "manual",
  });
  void logAudit({
    actor,
    action: "order.advance_status",
    targetTable: "orders",
    targetId: id,
    before: { status: before?.status ?? null },
    after: { status: next },
  });
  const { data: o } = await db
    .from("orders")
    .select("customer_email, customer_name, order_number")
    .eq("id", id)
    .single();
  if (o) void sendStatusEmail(o.customer_email, o.customer_name, o.order_number, next);
  revalidatePath("/partner");
  revalidatePath(`/partner/orders/${id}`);
  revalidatePath(`/shipments/${id}`);
  return { ok: true };
}

export async function reportIncident(id: string, note: string): Promise<ActionResult> {
  const actor = await requireActor(["driver", "merchant", "support", "admin"]);
  if (isActorError(actor)) return actor;

  const db = supabaseAdmin();
  const { data: order, error: readErr } = await db
    .from("orders")
    .select("order_number, customer_name")
    .eq("id", id)
    .single();
  if (readErr) return { error: readErr.message };

  const { error } = await db.from("orders").update({ incident: true }).eq("id", id);
  if (error) return { error: error.message };

  await db.from("status_log").insert({
    order_id: id,
    status: "Incident reported",
    by_who: actor.name,
    note,
  });
  void recordEvent({
    actor,
    eventType: "incident.reported",
    orderId: id,
    resultingStatus: "Issue",
    source: "manual",
    exceptionCode: "incident",
    exceptionNote: note,
  });
  void logAudit({
    actor,
    action: "incident.report",
    targetTable: "orders",
    targetId: id,
    reason: note,
  });
  await db.from("claims").insert({
    order_number: order.order_number,
    customer: order.customer_name,
    type: "Delivery issue",
    status: "Open",
    detail: note,
  });
  revalidatePath("/partner");
  revalidatePath("/admin/claims");
  return { ok: true };
}

export async function updateClaim(
  id: number,
  status: "Resolved" | "Refunded",
): Promise<ActionResult> {
  const actor = await requireActor(["admin", "support"]);
  if (isActorError(actor)) return actor;

  const db = supabaseAdmin();
  const { data: claim, error: readErr } = await db
    .from("claims")
    .select("order_number")
    .eq("id", id)
    .single();
  if (readErr) return { error: readErr.message };

  const { error } = await db.from("claims").update({ status }).eq("id", id);
  if (error) return { error: error.message };

  if (status === "Refunded") {
    await db
      .from("orders")
      .update({ payment: "Refunded" })
      .eq("order_number", claim.order_number);
  }
  void logAudit({
    actor,
    action: "claim.update",
    targetTable: "claims",
    targetId: String(id),
    after: { status },
  });
  revalidatePath("/admin/claims");
  return { ok: true };
}

export async function trackByCode(code: string): Promise<Order | null> {
  if (!code.trim()) return null;
  return getOrderByCode(code);
}

/**
 * Console sign-in.
 *
 * Accepts a real staff account (e-mail + password) first, so every admin
 * action is attributed to a named person as §3 requires. The shared
 * environment password stays as a fallback for the demo environment and for
 * recovering access when no staff account exists yet.
 */
export async function loginAdmin(formData: FormData) {
  const username = (formData.get("username") as string)?.trim() ?? "";
  const password = (formData.get("password") as string) ?? "";

  // ---- Staff account ----
  if (username.includes("@")) {
    const supabase = await createSupabaseServer();
    const { data, error } = await supabase.auth.signInWithPassword({
      email: username.toLowerCase(),
      password,
    });
    if (!error && data.user) {
      const { data: profile } = await supabaseAdmin()
        .from("app_users")
        .select("role, status")
        .eq("id", data.user.id)
        .maybeSingle();

      const role = (profile as { role?: string } | null)?.role;
      const status = (profile as { status?: string } | null)?.status;

      if (role === "admin" || role === "support") {
        if (status === "suspended") {
          await supabase.auth.signOut();
          return { error: "Ce compte est suspendu." };
        }
        const cookieStore = await cookies();
        cookieStore.set("admin_session", "authenticated", {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          maxAge: 60 * 60 * 24,
          path: "/",
        });
        return { success: true };
      }
      // Signed in, but not console staff — don't leave a half-open session.
      await supabase.auth.signOut();
      return { error: "Ce compte n'a pas accès à la console." };
    }
  }

  // ---- Shared environment password (fallback) ----
  const adminUser = process.env.ADMIN_USERNAME || "admin";
  const adminPass = process.env.ADMIN_PASSWORD;

  if (username === adminUser && password === adminPass) {
    const cookieStore = await cookies();
    cookieStore.set("admin_session", "authenticated", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24, // 1 day
      path: "/",
    });
    return { success: true };
  }

  return { error: "Identifiant ou mot de passe incorrect" };
}

/**
 * Sign out of the console.
 *
 * A staff member who signed in with their e-mail holds TWO sessions: the
 * admin_session cookie and a Supabase session. Dropping only the cookie
 * left them authenticated everywhere else - /merchant, /driver, /dashboard -
 * and still resolvable by getActor(), so later actions were attributed to
 * someone who believed they had logged out. Both must go.
 */
export async function logoutAdmin() {
  const cookieStore = await cookies();
  cookieStore.delete("admin_session");

  const supabase = await createSupabaseServer();
  await supabase.auth.signOut();
}


/**
 * Public tracking lookup (SN-TRK-01).
 *
 * Returns the customer-safe projection only — never pickup codes, actor
 * names or internal records. See lib/tracking.ts.
 */
export async function trackParcels(code: string): Promise<PublicTracking | null> {
  if (!code.trim()) return null;
  return getPublicTracking(code);
}
