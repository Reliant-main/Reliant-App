// The loop: read a page of listings, work out the fields, and fill only the blanks.
// WHAT IT MAY WRITE: metafieldsSet, on a product, in the "book" namespace, for the keys below. There is no other
// write in this program, so CashMonkey's SKU, barcode, quantity, price, title, description and tags can't be changed by it.
import { plan, finish, isMedia, GENRES, type Fields, type Listing, type Outcome } from "./rules.ts";

export const KEYS = ["author", "genre", "subgenre", "format", "condition", "isbn"] as const;
const LIST = "list.single_line_text_field", TEXT = "single_line_text_field";
const READ = `query($after: String, $q: String, $n: Int!) { products(first: $n, after: $after, sortKey: ID, query: $q) { nodes {
  id title descriptionHtml tags variants(first: 1) { nodes { sku barcodes(first: 3) { nodes { value } } } }
  metafields(first: 20, namespace: "book") { nodes { key value } } } } }`;
const WRITE = `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { metafields { key } userErrors { field message code } } }`;

export type Gql = (query: string, variables: object) => Promise<any>;
export type Found = { authors: string[]; categories: string[] } | null;
export type Item = { product_id: number; title: string; sku: string; status: "preview" | "review"; proposed: Fields; reasons: string[]; checked?: boolean };
export type State = { mode: "off" | "preview" | "write"; last_id: number; remaining: number | null };
export type Store = { save(items: Item[], s: { last_id: number; seen: number; filled: number; skipped: number; remaining: number | null }): Promise<void> };
export type Deps = { gql: Gql; store: Store; lookup(isbn: string): Promise<Found>; timeLeft(): boolean; now(): number; outsideOk?(): boolean };

type Input = { ownerId: string; namespace: "book"; key: string; type: string; value: string; compareDigest: null };
export function inputsFor(id: string, f: Fields, have: Set<string>): Input[] {
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(id)) throw new Error("Not a product: " + id);
  const out: Input[] = [];
  for (const key of KEYS) {
    const v = f[key]; if (v == null || v.length === 0 || have.has(key)) continue;
    // compareDigest null = Shopify refuses the write if the field was filled by anyone in the meantime.
    out.push({ ownerId: id, namespace: "book", key, type: key === "author" ? LIST : TEXT, value: Array.isArray(v) ? JSON.stringify(v) : v, compareDigest: null });
  }
  return out;
}
async function write(gql: Gql, groups: Input[][]): Promise<{ filled: number; skipped: number }> {
  let filled = 0, skipped = 0;
  const send = async (g: Input[][]) => ((await gql(WRITE, { m: g.flat() })).metafieldsSet.userErrors ?? []) as { message: string }[];
  for (let i = 0; i < groups.length; i += 4) {                    // 4 listings x 6 fields = 24; Shopify's limit is 25 a call
    const g = groups.slice(i, i + 4);
    if (!(await send(g)).length) { filled += g.length; continue; }
    for (const one of g) (await send([one])).length ? skipped++ : filled++;   // one bad listing must not hold back the others
  }
  return { filled, skipped };
}
const num = (gid: string) => Number(gid.split("/").pop());

export async function run(s: State, d: Deps): Promise<State & { seen: number; filled: number; skipped: number }> {
  let { last_id, remaining } = s; let seen = 0, filled = 0, skipped = 0;
  while (s.mode !== "off" && d.timeLeft() && (remaining === null || remaining > 0)) {
    const n = Math.min(40, remaining ?? 40);
    // CashMonkey creates a listing and then keeps adding to it for a few seconds, so anything under 15 minutes old waits.
    const before = new Date(d.now() - 15 * 60_000).toISOString();
    const nodes: any[] = (await d.gql(READ, { after: null, q: `id:>${last_id} AND created_at:<'${before}'`, n })).products.nodes;
    if (!nodes.length) break;
    const items: Item[] = [], groups: Input[][] = []; let upTo = last_id, count = 0;
    for (const p of nodes) {
      if (count && !d.timeLeft()) break;
      const v = p.variants.nodes[0] ?? {};
      const l: Listing = { id: p.id, title: p.title, descriptionHtml: p.descriptionHtml ?? "", tags: p.tags, sku: v.sku ?? "", barcodes: (v.barcodes?.nodes ?? []).map((b: any) => b.value) };
      const have = new Set<string>(p.metafields.nodes.map((m: any) => m.key));
      let o: Outcome = plan(l);
      o.lookup = o.lookup.filter((k) => !have.has(k));
      if (o.lookup.length) o = finish(o, o.fields.isbn ? await d.lookup(o.fields.isbn) : null);
      // Where the genre was already filled in differently, our subgenre may not belong to it.
      const was = p.metafields.nodes.find((m: any) => m.key === "genre")?.value;
      if (was && was !== o.fields.genre) delete o.fields.subgenre;
      const inputs = inputsFor(p.id, o.fields, have);
      if (inputs.length) groups.push(inputs);
      const row = { product_id: num(p.id), title: p.title, sku: l.sku, proposed: o.fields, reasons: o.review, checked: d.outsideOk?.() ?? true };   // checked = both book sites were answering
      if (s.mode === "preview") items.push({ ...row, status: "preview" }); else if (o.review.length) items.push({ ...row, status: "review" });
      upTo = num(p.id); count++;
    }
    const w = s.mode === "write" ? await write(d.gql, groups) : { filled: 0, skipped: 0 };
    last_id = upTo; if (remaining !== null) remaining -= count;
    seen += count; filled += w.filled; skipped += w.skipped;
    await d.store.save(items, { last_id, seen: count, filled: w.filled, skipped: w.skipped, remaining });   // saved after each page, so a stop loses nothing
  }
  return { ...s, last_id, remaining, seen, filled, skipped };
}

// ---- Second try ----------------------------------------------------------------------------------------------------
// Books on the owner's list for a missing author or genre, filled while Google's daily allowance was used up, get asked again.
// Writes author and genre only, and only where they are still blank.
export type Again = { product_id: number; proposed: Fields; reasons: string[] };
export type AgainStore = { next(n: number): Promise<Again[]>; save(items: Again[], gone: number[]): Promise<void> };
const READ_IDS = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title descriptionHtml tags variants(first: 1) { nodes { sku barcodes(first: 3) { nodes { value } } } }
  metafields(first: 20, namespace: "book") { nodes { key value } } } } }`;
const NEEDS: Record<string, string> = { author: "NEEDS AUTHOR", genre: "NEEDS GENRE" };

export async function again(d: Deps & { again: AgainStore }): Promise<{ tried: number; found: number; gone: number }> {
  let tried = 0, found = 0, gone = 0;
  while (d.timeLeft() && (d.outsideOk?.() ?? true)) {
    const rows = await d.again.next(10); if (!rows.length) break;
    const nodes: any[] = (await d.gql(READ_IDS, { ids: rows.map((r) => `gid://shopify/Product/${r.product_id}`) })).nodes;
    const out: Again[] = [], lost: number[] = [], groups: Input[][] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i], p = nodes[i];
      if (!p?.id) { lost.push(r.product_id); continue; }                 // sold and taken down since
      if (!d.timeLeft()) break;
      if (isMedia(p.tags)) { out.push({ ...r, reasons: [] }); continue; }  // not a book: off the list, nothing written
      const v = p.variants.nodes[0] ?? {}, have = new Set<string>(p.metafields.nodes.map((m: any) => m.key));
      const o = plan({ id: p.id, title: p.title, descriptionHtml: p.descriptionHtml ?? "", tags: p.tags, sku: v.sku ?? "", barcodes: (v.barcodes?.nodes ?? []).map((b: any) => b.value) });
      const lookup = o.lookup.filter((k) => !have.has(k));
      const answer = lookup.length && o.fields.isbn ? await d.lookup(o.fields.isbn) : null;
      if (!(d.outsideOk?.() ?? true)) break;                             // allowance ran out on this one: leave it for next time
      const done = finish({ ...o, lookup, review: [] }, answer);
      const f: Fields = {}; for (const k of ["author", "genre"] as const) if (!have.has(k) && done.fields[k]) (f as any)[k] = done.fields[k];
      const inputs = inputsFor(p.id, f, have); if (inputs.length) { groups.push(inputs); found++; }
      let reasons = r.reasons.filter((x) => !Object.values(NEEDS).includes(x));
      if (f.author || have.has("author")) reasons = reasons.filter((x) => !/^(Only one name given|Author text is unclear)/.test(x));
      out.push({ product_id: r.product_id, proposed: { ...r.proposed, ...f }, reasons: [...new Set([...reasons, ...done.review])] });
      tried++;
    }
    await write(d.gql, groups);
    gone += lost.length;
    await d.again.save(out, lost);
    if (!out.length && !lost.length) break;
  }
  return { tried, found, gone };
}

// ---- Approved suggestions ------------------------------------------------------------------------------------------
// Genres (and now and then an author or subgenre) the owner approved outside the App, waiting in shopify_fields_items.suggest.
export type Suggested = Again & { suggest: { genre?: string; subgenre?: string; author?: string[] } };
export async function applySuggested(d: Deps & { suggested: { next(n: number): Promise<Suggested[]> }; again: AgainStore }): Promise<number> {
  let done = 0;
  while (d.timeLeft()) {
    const rows = await d.suggested.next(40); if (!rows.length) break;
    const nodes: any[] = (await d.gql(READ_IDS, { ids: rows.map((r) => `gid://shopify/Product/${r.product_id}`) })).nodes;
    const out: Again[] = [], lost: number[] = [], groups: Input[][] = [];
    rows.forEach((r, i) => {
      const p = nodes[i]; if (!p?.id) { lost.push(r.product_id); return; }
      const have = new Set<string>(p.metafields.nodes.map((m: any) => m.key)), s = r.suggest, f: Fields = {};
      if (s.genre && GENRES.includes(s.genre) && !have.has("genre")) { f.genre = s.genre; if (s.subgenre) f.subgenre = s.subgenre; }
      if (s.author?.length && !have.has("author")) f.author = s.author;
      const inputs = inputsFor(p.id, f, have); if (inputs.length) { groups.push(inputs); done++; }
      const solved = (k: "author" | "genre") => have.has(k) || !!f[k];
      const reasons = r.reasons.filter((x) => !(x === NEEDS.genre && solved("genre")) && !((x === NEEDS.author || /^(Only one name given|Author text is unclear)/.test(x)) && solved("author")));
      out.push({ product_id: r.product_id, proposed: { ...r.proposed, ...f }, reasons });
    });
    await write(d.gql, groups);
    await d.again.save(out, lost);
  }
  return done;
}
