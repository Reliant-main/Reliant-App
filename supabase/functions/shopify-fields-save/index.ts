// Saves a correction from the App's Shopify listings to check page to Shopify. Owners only.
// It can only change a listing that is on the review list, and only its author, genre and subgenre.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { connect } from "../shopify-fields/shopify.ts";
import { checkEdit } from "../shopify-fields/edit.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "content-type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  // New-style Supabase key first; the old one is retired at the end of 2026.
  const pub = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}").default ?? Deno.env.get("SUPABASE_ANON_KEY")!;
  const me = createClient(Deno.env.get("SUPABASE_URL")!, pub, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } }, auth: { persistSession: false } });
  const { data: owner } = await me.rpc("is_owner");
  if (owner !== true) return json({ error: "Only an owner can do this." }, 403);
  const c = checkEdit(await req.json().catch(() => null));
  if ("error" in c) return json({ error: c.error }, 400);
  const { data: row } = await me.from("shopify_fields_items").select("product_id").eq("product_id", c.id).maybeSingle();
  if (!row) return json({ error: "That listing is no longer on the list. Press Refresh." }, 409);
  try {
    const gql = await connect();
    const found = await gql("query($id: ID!) { product(id: $id) { id } }", { id: `gid://shopify/Product/${c.id}` });
    if (found.product) {
      const r = await gql("mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }", { m: c.inputs });
      const e = r.metafieldsSet.userErrors?.[0]; if (e) return json({ error: "Shopify didn't accept it: " + e.message }, 400);
      if (c.clearSubgenre) await gql("mutation($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { message } } }", { m: [{ ownerId: `gid://shopify/Product/${c.id}`, namespace: "book", key: "subgenre" }] });
    }
    const { error } = await me.from("shopify_fields_items").delete().eq("product_id", c.id);
    if (error) return json({ ok: true, warning: "Saved to Shopify, but it's still on this list: " + error.message });
    return json({ ok: true, gone: !found.product });
  } catch (e) {
    console.log("save failed", String((e as Error).message ?? e));
    return json({ error: "Shopify didn't answer. Nothing was lost; try again in a minute." }, 502);
  }
});
