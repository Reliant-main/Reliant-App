// Page reader intake: the Reliant browser extension reads sales off the live page (Whatnot, TikTok, eBay)
// and sends them here. Interim until each platform's official connection is in place.
// Every request must carry a connection code (made in the Ticket System by an owner or manager);
// only its SHA-256 is stored, so the code can't be read back from the database.
//   hello      check the code
//   capture    Learning samples
//   sale       one sale (sent again when its payment status changes; the order id keeps it to one ticket)
//   heartbeat  every ~20 s while Reading: when the reader last heard the app's sales list, and the order ids
//              on it, so the Ticket System can warn when the reader goes quiet or a sale didn't arrive.
//   panel      the sidebar's view of the current show for one app (sales, buyer numbers, payment status, reader status)
//   buyer      one buyer's purchases this show and earlier shows on the same app, open requests and life events
//   reprint    Print another chit: the computer that prints chits picks it up (when the show computer doesn't print)
//   claim      the show computer is about to print a sale's chit: only the first to claim a sale prints it
//   unclaim    that print failed, so the chit is free for a backup printer to print
//   layout     the saved chit layout, so the show computer prints the same chit as the Ticket System
// Every request may carry "studio" (Studio 1 / Studio 2, set once on each show computer): the show is stamped
// with it, so each studio's Ticket System page follows its own show.
// Whatnot runs with both: the page reader makes the ticket at the gavel (so a buyer whose payment fails still gets
// a chit), in the same show as Whatnot's official orders, and record_live_order attaches the official order to it.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const PLATFORMS = new Set(["WN", "TT", "EB"]);
const STATUSES = new Set(["awaiting_payment", "paid", "cancelled", "payment_failed"]);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-reader-code",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

async function sha256(s: string) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const clip = (v: unknown, n: number) => (v == null ? null : String(v).slice(0, n));
const studioOf = (v: unknown) => { const s = clip(v, 40)?.trim(); return s ? s : null; };
// a show takes the studio of the first show computer that reports it (later reports don't move it)
async function stampStudio(showId: number | null, studio: string | null) {
  if (showId && studio) await db.from("live_shows").update({ studio }).eq("id", showId).is("studio", null);
}
const isoOr = (v: unknown, d: string | null) => (v != null && !isNaN(Date.parse(String(v))) ? new Date(String(v)).toISOString() : d);

// app_settings.value is a text column holding JSON, e.g. {"WN": "official", "TT": "page", "EB": "page"}
const SOURCE_DEFAULTS: Record<string, string> = { WN: "official", TT: "page", EB: "page" };
async function sources(): Promise<Record<string, string>> {
  const { data } = await db.from("app_settings").select("value").eq("key", "sale_sources").maybeSingle();
  let v: unknown = data?.value;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = null; } }
  return v && typeof v === "object" && !Array.isArray(v) ? { ...SOURCE_DEFAULTS, ...(v as Record<string, string>) } : SOURCE_DEFAULTS;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "not found" }, 404);

  const code = req.headers.get("x-reader-code") ?? "";
  if (!/^rpr_[0-9a-f]{36}$/.test(code)) return json({ error: "This extension isn't connected. Paste a connection code from the Ticket System." }, 401);
  const { data: row } = await db.from("page_reader_codes").select("id, label, revoked_at, last_used_at").eq("code_hash", await sha256(code)).maybeSingle();
  if (!row || row.revoked_at) return json({ error: "That connection code isn't valid anymore. Make a new one in the Ticket System." }, 401);
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
    await db.from("page_reader_codes").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
  const platform = String(body?.platform ?? "");
  const studio = studioOf(body?.studio);

  if (body?.type === "hello") return json({ ok: true, sources: await sources() });

  if (body?.type === "capture") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    // keep the learning table small: at most 4,000 samples per code per hour
    const since = new Date(Date.now() - 3600_000).toISOString();
    const { count } = await db.from("page_reader_captures").select("id", { count: "exact", head: true }).eq("code_id", row.id).gte("captured_at", since);
    if ((count ?? 0) > 4000) return json({ ok: true, stored: 0, full: true });
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 60).map((it: any) => ({
      code_id: row.id, platform_code: platform, page_url: clip(body.url, 500), kind: clip(it?.kind, 20), sample: clip(it?.sample, 8000),
    })).filter((r: any) => r.sample);
    if (items.length) {
      const { error } = await db.from("page_reader_captures").insert(items);
      if (error) return json({ error: "storage error" }, 500);
    }
    return json({ ok: true, stored: items.length });
  }

  if (body?.type === "sale") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const src = await sources();
    // Whatnot: the page reader always makes tickets (its official orders attach to them); other apps follow the setting
    if (src[platform] !== "page" && platform !== "WN") return json({ ok: true, skipped: "This app's sales come from its official connection." });
    const username = clip(body?.buyer?.username, 120)?.trim();
    const showKey = clip(body?.show_key, 200)?.trim();
    const eventId = clip(body?.event_id, 200)?.trim();
    const price = Number(body?.price);
    if (!showKey || !eventId) return json({ error: "missing show or sale id" }, 400);
    const buyerId = clip(body?.buyer?.id, 120) || (username ? "u:" + username.toLowerCase() : null);
    const st = STATUSES.has(String(body?.status)) ? String(body.status) : "page_reader";
    const live = String(body?.livestream_id ?? "");
    const officialId = String(body?.order_id ?? "");
    const order = {
      id: `PAGE-${platform}-${eventId}`,
      // Whatnot: the same show as Whatnot's official orders, so buyer numbers are shared
      show_id: platform === "WN" && /^[0-9a-f-]{36}$/.test(live) ? live : `PAGE-${showKey}`,
      buyer: buyerId ? { id: buyerId, username: username || null, display_name: clip(body?.buyer?.display_name, 120) } : null,
      amounts: Number.isFinite(price) && price >= 0
        ? { subtotal: { amount: String(price) }, total: { amount: String(price), currency: "USD" } }
        : {},
      created_at: isoOr(body?.at, new Date().toISOString()),
      status: st,
      transaction_type: clip(body?.kind, 40),
      item_title: clip(body?.title, 300),
      page_url: clip(body?.url, 500),
      official_order_id: /^\d{1,30}$/.test(officialId) ? officialId : null,
      pay_note: clip(body?.failed_note, 200),
    };
    const { data, error } = await db.rpc("record_live_order", { p_platform: platform, p_order: order });
    if (error) return json({ error: error.message }, 500);
    if (data?.sale_id && !data?.matched) await db.from("live_sales").update({ source: "page" }).eq("id", data.sale_id).like("platform_order_id", "PAGE-%");
    let orderNo: number | null = null;
    if (data?.sale_id) {
      const { data: sl } = await db.from("live_sales").select("live_show_id, show_order_no").eq("id", data.sale_id).maybeSingle();
      orderNo = sl?.show_order_no ?? null;
      if (studio) await stampStudio(sl?.live_show_id ?? null, studio);
    }
    return json({ ok: true, ...data, order_no: orderNo });
  }

  if (body?.type === "heartbeat") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const showKey = clip(body?.show_key, 200)?.trim() || null;
    const ids: string[] = (Array.isArray(body?.feed_ids) ? body.feed_ids : []).slice(0, 1000).map((x: unknown) => String(x)).filter((x: string) => /^[\w-]{1,120}$/.test(x));
    let showId: number | null = null;
    let missing: string[] = [];
    if (showKey) {
      // Whatnot's shows are kept under Whatnot's own livestream id (shared with its official orders)
      const wn = platform === "WN" ? /^WN-([0-9a-f-]{36})-/.exec(showKey) : null;
      const { data: sh } = await db.from("live_shows").select("id").eq("platform_code", platform).eq("platform_show_id", wn ? wn[1] : `PAGE-${showKey}`).maybeSingle();
      showId = sh?.id ?? null;
      await stampStudio(showId, studio);
    }
    const src = await sources();
    if (ids.length && src[platform] === "page") {
      const have = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200).map((x) => `PAGE-${platform}-${x}`);
        const { data: got } = await db.from("live_sales").select("platform_order_id").eq("platform_code", platform).in("platform_order_id", chunk);
        for (const g of got ?? []) have.add(g.platform_order_id);
      }
      missing = ids.filter((x) => !have.has(`PAGE-${platform}-${x}`));
    }
    const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
    const feedTotal = num(body?.feed_total);
    const sent = num(body?.sent_count);
    await db.from("page_reader_status").upsert({
      code_id: row.id, platform_code: platform, code_label: clip(row.label, 120), show_key: showKey, live_show_id: showId,
      feed_seen_at: isoOr(body?.feed_seen_at, null), feed_total: feedTotal, feed_missing: missing.length,
      page_visible: body?.visible === false ? false : true, sent_count: sent, page_url: clip(body?.url, 500),
      studio, print_on: body?.printer?.on === true, printer_ok: body?.printer?.on === true ? body?.printer?.ok === true : null,
      printer_name: clip(body?.printer?.name, 120), updated_at: new Date().toISOString(),
    });
    return json({ ok: true, missing: missing.slice(0, 200) });
  }

  if (body?.type === "panel") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const showKey = clip(body?.show_key, 200)?.trim() || null;
    const { data, error } = await db.rpc("reader_panel", { p_platform: platform, p_show_key: showKey });
    if (error) return json({ error: error.message }, 500);
    const { data: st } = await db.from("page_reader_status").select("feed_seen_at, feed_total, feed_missing, page_visible, updated_at, code_label")
      .eq("platform_code", platform).order("updated_at", { ascending: false }).limit(1);
    const src = await sources();
    return json({ ok: true, source: src[platform] ?? null, reader: st?.[0] ?? null, now: new Date().toISOString(), ...data });
  }

  if (body?.type === "buyer") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const id = Number(body?.buyer_id);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "missing buyer" }, 400);
    const { data, error } = await db.rpc("reader_buyer", { p_platform: platform, p_buyer: id });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true, ...data });
  }

  if (body?.type === "reprint") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const id = Number(body?.sale_id);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "missing sale" }, 400);
    const { data, error } = await db.rpc("reader_reprint", { p_platform: platform, p_sale: id });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: !data?.error, ...data });
  }

  if (body?.type === "claim" || body?.type === "unclaim") {
    if (!PLATFORMS.has(platform)) return json({ error: "unknown platform" }, 400);
    const id = Number(body?.sale_id);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "missing sale" }, 400);
    if (body.type === "claim") {
      // only a sale from the last hour, and only if nothing has printed it yet
      const { data, error } = await db.from("live_sales").update({ chit_printed_at: new Date().toISOString() })
        .eq("id", id).eq("platform_code", platform).is("chit_printed_at", null)
        .gte("received_at", new Date(Date.now() - 3600_000).toISOString()).select("id");
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, claimed: !!(data && data.length) });
    }
    // the print failed: free the chit again (only one claimed in the last 5 minutes)
    const { error } = await db.from("live_sales").update({ chit_printed_at: null })
      .eq("id", id).eq("platform_code", platform).gte("chit_printed_at", new Date(Date.now() - 300_000).toISOString());
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }

  if (body?.type === "layout") {
    const { data } = await db.from("app_settings").select("value").eq("key", "chit_layout").maybeSingle();
    let look: unknown = null;
    try { look = data?.value ? JSON.parse(String(data.value)) : null; } catch { look = null; }
    return json({ ok: true, look });
  }

  return json({ error: "unknown request" }, 400);
});
