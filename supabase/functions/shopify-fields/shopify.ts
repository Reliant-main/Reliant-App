// The Shopify connection, shared by shopify-fields and shopify-fields-save.
// Secrets: SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET.
declare const Deno: any;
const API = "2026-10";
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function connect() {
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
