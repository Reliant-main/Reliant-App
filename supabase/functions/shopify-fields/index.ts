// shopify-fields: fills blank "book" metafields on Shopify listings behind CashMonkey's uploads.
// Started by the database every 5 minutes (db/2026-12-15_shopify_book_fields.sql) with a key kept in the Vault.
// Does nothing until shopify_fields_state.mode is changed from 'off'.
// Secrets (typed in by the owner in Supabase, never in this repository): SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { run, again, applySuggested, type Found } from "./engine.ts";
import { connect, wait } from "./shopify.ts";
import { genreFromOutside } from "./rules.ts";

const RUN_MS = 100_000;
// Supabase retires the old service_role key at the end of 2026; use the new secret key whenever the project has one.
const key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const must = <T>(r: { data: T; error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); return r.data; };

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
    a = (v?.authors ?? []).map((x: any) => x.name); c = (v?.subjects ?? []).map((x: any) => x.name).slice(0, 40);
  } catch (e) { console.log("openlibrary failed", isbn, String(e)); }
  const gkey = Deno.env.get("GOOGLE_BOOKS_KEY");
  // Open Library often calls a children's book plain "Fiction" or "Humor", so Google gets a say on those too.
  const unsure = ["", "Fiction", "Humor & Entertainment"].includes(genreFromOutside(c));
  if (gkey && !googleOff && (!a.length || unsure)) try {
    const v = (await get(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}&maxResults=1&key=${encodeURIComponent(gkey)}`)).items?.[0]?.volumeInfo;
    if (!a.length) a = v?.authors ?? []; if (unsure) c = [...c, ...(v?.categories ?? [])];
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
    const deps = {
      gql: await connect(), lookup, timeLeft: () => Date.now() - start < RUN_MS, now: () => Date.now(), outsideOk: () => !googleOff,
      store: { save: async (items: unknown, s: unknown) => { must(await db.rpc("shopify_fields_save", { items, s })); } },
      suggested: { next: async (n: number) => must(await db.rpc("shopify_fields_suggest_next", { n })) as any[] },
      again: {
        next: async (n: number) => must(await db.rpc("shopify_fields_again_next", { n })) as any[],
        save: async (items: unknown, gone: number[]) => { must(await db.rpc("shopify_fields_again_save", { items, gone })); },
      },
    };
    const r = await run({ mode: state.mode, last_id: Number(state.last_id), remaining: state.remaining }, deps);
    const suggested = state.mode === "write" ? await applySuggested(deps) : 0;
    // New listings come first. With time to spare, books on the list that missed out on Google are tried again.
    const second = state.mode === "write" && Date.now() - start < RUN_MS / 2 ? await again(deps) : null;
    await db.rpc("shopify_fields_release", { err: null });
    return json({ seen: r.seen, filled: r.filled, skipped: r.skipped, suggested, again: second });
  } catch (e) {
    await db.rpc("shopify_fields_release", { err: String((e as Error).message ?? e).slice(0, 500) });
    return json({ error: "Run failed; see shopify_fields_state.last_error" }, 500);
  }
});
