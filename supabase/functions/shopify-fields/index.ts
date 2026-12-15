// shopify-fields: fills blank "book" metafields on Shopify listings behind CashMonkey's uploads.
// Started by the database every 5 minutes (db/2026-12-15_shopify_book_fields.sql) with a key kept in the Vault.
// Does nothing until shopify_fields_state.mode is changed from 'off'.
// Secrets (typed in by the owner in Supabase, never in this repository): SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { run, type Found } from "./engine.ts";

const API = "2026-10", RUN_MS = 100_000;
// Supabase retires the old service_role key at the end of 2026; use the new secret key whenever the project has one.
const key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const must = <T>(r: { data: T; error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); return r.data; };

async function connect() {
  const shop = Deno.env.get("SHOPIFY_SHOP") ?? "", client_id = Deno.env.get("SHOPIFY_CLIENT_ID") ?? "", client_secret = Deno.env.get("SHOPIFY_CLIENT_SECRET") ?? "";
  if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop) || !client_id || !client_secret) throw new Error("The Shopify connection isn't set up yet");
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id, client_secret }) });
  if (!r.ok) throw new Error("Shopify sign-in failed: " + r.status);
  const token = (await r.json()).access_token;
  return async (query: string, variables: object) => {
    for (let tries = 0; tries < 6; tries++) {
      const res = await fetch(`https://${shop}/admin/api/${API}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query, variables }) });
      if (res.status === 429 || res.status >= 500) { await wait(2000 * (tries + 1)); continue; }
      const b = await res.json();
      if (b.errors?.some?.((e: any) => e.extensions?.code === "THROTTLED")) { await wait(2000 * (tries + 1)); continue; }
      if (b.errors) throw new Error("Shopify: " + JSON.stringify(b.errors).slice(0, 400));
      const t = b.extensions?.cost?.throttleStatus; if (t && t.currentlyAvailable < 300) await wait(1500);   // leave room for CashMonkey and the store
      return b.data;
    }
    throw new Error("Shopify stayed busy");
  };
}

// Open Library first, then Google Books for whatever is still missing (the owner's choice, 2026-12-15).
// Google is used only when GOOGLE_BOOKS_KEY is saved; its free allowance is limited per day, so it stops for the run once refused.
// A miss or an outage returns what there is, and never stops the run.
let googleOff = false;
async function lookup(isbn: string): Promise<Found> {
  const get = async (u: string) => { const r = await fetch(u, { headers: { "User-Agent": "ReliantBookstore/1.0 (contact@reliantbookstore.com)" }, signal: AbortSignal.timeout(6000) }); if (!r.ok) throw r.status; return r.json(); };
  let a: string[] = [], c: string[] = [];
  try {
    await wait(1000);                                    // Open Library asks for about one request a second
    const v = (await get(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`))[`ISBN:${isbn}`];
    a = (v?.authors ?? []).map((x: any) => x.name); c = (v?.subjects ?? []).map((x: any) => x.name).slice(0, 12);
  } catch (e) { console.log("openlibrary failed", isbn, String(e)); }
  const gkey = Deno.env.get("GOOGLE_BOOKS_KEY");
  if (gkey && !googleOff && (!a.length || !c.length)) try {
    const v = (await get(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}&maxResults=1&key=${encodeURIComponent(gkey)}`)).items?.[0]?.volumeInfo;
    if (!a.length) a = v?.authors ?? []; if (!c.length) c = v?.categories ?? [];
    console.log("google", isbn, JSON.stringify(a), JSON.stringify(c));
  } catch (e) { const why = typeof e === "number" ? e : "no answer"; console.log("google failed", isbn, why); if (why === 429 || why === 403) googleOff = true; }
  return a.length || c.length ? { authors: a, categories: c } : null;
}

Deno.serve(async (req) => {
  const { data: ok } = await db.rpc("shopify_fields_key_ok", { k: req.headers.get("x-run-key") ?? "" });
  if (ok !== true) return json({ error: "Not allowed" }, 401);
  const state = must(await db.rpc("shopify_fields_claim")) as any;        // one run at a time
  if (!state?.mode) return json({ skipped: "off or already running" });
  const start = Date.now();
  try {
    const r = await run({ mode: state.mode, last_id: Number(state.last_id), remaining: state.remaining }, {
      gql: await connect(), lookup, timeLeft: () => Date.now() - start < RUN_MS, now: () => Date.now(),
      store: { save: async (items, s) => { must(await db.rpc("shopify_fields_save", { items, s })); } },
    });
    await db.rpc("shopify_fields_release", { err: null });
    return json({ seen: r.seen, filled: r.filled, skipped: r.skipped });
  } catch (e) {
    await db.rpc("shopify_fields_release", { err: String((e as Error).message ?? e).slice(0, 500) });
    return json({ error: "Run failed; see shopify_fields_state.last_error" }, 500);
  }
});
