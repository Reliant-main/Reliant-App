import { test } from "node:test";
import assert from "node:assert/strict";
import { run, inputsFor } from "./engine.ts";
const P = (id: number, have: string[] = []) => ({ id: `gid://shopify/Product/${id}`, title: "Book " + id, tags: ["book", "Good", "Fiction - Mystery"],
  descriptionHtml: "x<br>Condition: Good<br>Author/Artist:Robb, J. D.<br>Binding: Hardcover<br>", variants: { nodes: [{ sku: `X${id}_ns`, barcodes: { nodes: [{ value: "0399155481" }] } }] },
  metafields: { nodes: have.map((key) => ({ key, value: key === "genre" ? "Fiction" : "kept" })) } });
function shop(n: number, o: { have?: Record<number, string[]>; bad?: number } = {}) {
  const calls: any[] = [], all = Array.from({ length: n }, (_, i) => P(i + 1, o.have?.[i + 1]));
  const gql = async (q: string, v: any) => {
    if (q.startsWith("query")) return { products: { nodes: all.filter((p) => +p.id.split("/").pop()! > parseInt(v.q.slice(4))).slice(0, v.n) } };
    calls.push({ q, m: v.m }); const bad = v.m.some((m: any) => m.ownerId.endsWith("/" + o.bad));
    return { metafieldsSet: { userErrors: bad ? [{ message: "stale" }] : [] } };
  };
  const saved: any[] = [];
  return { calls, saved, deps: { gql, store: { save: async (i: any, s: any) => void saved.push({ i, s }) }, lookup: async () => null, timeLeft: () => true, now: () => Date.UTC(2026, 11, 15) } };
}
test("off and preview never write", async () => {
  for (const mode of ["off", "preview"] as const) { const s = shop(10); const r = await run({ mode, last_id: 0, remaining: null }, s.deps); assert.equal(s.calls.length, 0); assert.equal(r.seen, mode === "off" ? 0 : 10); }
});
test("write touches only book fields on products, within Shopify's limit", async () => {
  const s = shop(95); const r = await run({ mode: "write", last_id: 0, remaining: null }, s.deps);
  assert.equal(r.filled, 95); assert.equal(r.last_id, 95);
  for (const c of s.calls) { assert.ok(c.q.includes("metafieldsSet") && c.m.length <= 25);
    for (const m of c.m) { assert.equal(m.namespace, "book"); assert.match(m.ownerId, /Product\/\d+$/); assert.equal(m.compareDigest, null); assert.ok(["author", "genre", "subgenre", "format", "condition", "isbn"].includes(m.key)); } }
});
test("filled fields are left alone", async () => {
  const s = shop(1, { have: { 1: ["author", "genre"] } }); await run({ mode: "write", last_id: 0, remaining: null }, s.deps);
  assert.deepEqual(s.calls[0].m.map((m: any) => m.key), ["subgenre", "format", "condition", "isbn"]);
});
test("a batch limit stops it, and one bad listing doesn't block the rest", async () => {
  const s = shop(200, { bad: 3 }); const r = await run({ mode: "write", last_id: 0, remaining: 50 }, s.deps);
  assert.equal(r.seen, 50); assert.equal(r.remaining, 0); assert.equal(r.skipped, 1); assert.equal(r.filled, 49);
});
test("no subgenre where a different genre was already set", async () => {
  const s = shop(1, { have: { 1: ["genre"] } }); const g = s.deps.gql;
  s.deps.gql = async (q: string, v: any) => { const r: any = await g(q, v); if (q.startsWith("query")) { assert.match(v.q, /created_at:<'2026-12-14T23:45/); r.products.nodes.forEach((p: any) => p.metafields.nodes[0].value = "History"); } return r; };
  await run({ mode: "write", last_id: 0, remaining: null }, s.deps);
  assert.ok(!s.calls[0].m.some((m: any) => m.key === "subgenre" || m.key === "genre"));
});
test("refuses anything that isn't a product", () => assert.throws(() => inputsFor("gid://shopify/ProductVariant/1", { genre: "Fiction" }, new Set())));
import { again } from "./engine.ts";
function second(rows: any[], products: Record<number, any>, o: { lookup?: any; outOfGoogleAt?: number } = {}) {
  const writes: any[] = [], saved: any[] = []; let left = [...rows], looks = 0, off = false;
  const gql = async (q: string, v: any) => { if (q.startsWith("query")) return { nodes: v.ids.map((id: string) => products[+id.split("/").pop()!] ?? null) }; writes.push(...v.m); return { metafieldsSet: { userErrors: [] } }; };
  const deps: any = { gql, timeLeft: () => true, now: () => 0, outsideOk: () => !off, store: { save: async () => {} },
    lookup: async (i: string) => { if (++looks === o.outOfGoogleAt) off = true; return o.lookup ?? null; },
    again: { next: async (n: number) => left.slice(0, n), save: async (items: any[], gone: number[]) => { saved.push({ items, gone }); const d = [...items.map((x) => x.product_id), ...gone]; left = left.filter((r) => !d.includes(r.product_id)); } } };
  return { deps, writes, saved };
}
const bare = (id: number, have: string[] = []) => ({ ...P(id, have), tags: ["book", "Good"], descriptionHtml: "x<br>Author/Artist:Cullinan<br>Binding: Paperback<br>" });
const row = (id: number, reasons: string[]) => ({ product_id: id, proposed: { isbn: "0399155481" }, reasons });
test("second try fills only blank author and genre, and keeps other notes", async () => {
  const s = second([row(1, ["Only one name given: Cullinan", "NEEDS AUTHOR", "NEEDS GENRE"]), row(2, ["NEEDS GENRE", "a note"]), row(3, ["NEEDS GENRE"])],
    { 1: bare(1), 2: bare(2, ["author", "genre"]) }, { lookup: { authors: ["Mary Cullinan"], categories: ["Juvenile Fiction"] } });
  assert.deepEqual(await again(s.deps), { tried: 2, found: 1, gone: 1 });
  assert.deepEqual(s.writes.map((m) => [m.ownerId.split("/").pop(), m.key, m.value, m.compareDigest]), [["1", "author", '["Mary Cullinan"]', null], ["1", "genre", "Children's Books", null]]);
  assert.deepEqual(s.saved[0].gone, [3]); assert.deepEqual(s.saved[0].items[0].reasons, ['Genre "Children\'s Books" came from an outside book site']);
  assert.deepEqual(s.saved[0].items[1].reasons, ["a note"]);                 // answered elsewhere: nothing written over it
});
test("second try keeps what is still missing, and stops when Google's allowance runs out", async () => {
  const rows = [1, 2, 3].map((i) => row(i, ["NEEDS AUTHOR", "NEEDS GENRE"])), ps = { 1: bare(1), 2: bare(2), 3: bare(3) };
  const a = second(rows, ps); await again(a.deps); assert.deepEqual(a.saved[0].items[0].reasons, ["NEEDS AUTHOR", "NEEDS GENRE"]); assert.equal(a.writes.length, 0);
  const b = second(rows, ps, { outOfGoogleAt: 2 }); assert.deepEqual(await again(b.deps), { tried: 1, found: 0, gone: 0 }); assert.equal(b.saved[0].items.length, 1);
});
test("second try takes media off the list without writing", async () => {
  const s = second([row(1, ["NEEDS GENRE"])], { 1: { ...bare(1), tags: ["DVD", "Good"] } }, { lookup: { authors: ["A B"], categories: ["Fiction"] } });
  await again(s.deps); assert.equal(s.writes.length, 0); assert.deepEqual(s.saved[0].items[0].reasons, []);
});
import { applySuggested } from "./engine.ts";
test("approved suggestions fill blanks only, and what's answered comes off the list", async () => {
  const r = (id: number, reasons: string[], suggest: any) => ({ ...row(id, reasons), suggest });
  const rows = [r(1, ["NEEDS GENRE"], { genre: "Travel" }), r(2, ["NEEDS AUTHOR", "NEEDS GENRE"], { genre: "History" }), r(3, ["NEEDS GENRE"], { genre: "Travel" }), r(4, ["NEEDS GENRE"], { genre: "Nonsense" }), r(5, ["NEEDS GENRE"], { genre: "Travel" }), r(6, ["NEEDS AUTHOR", "NEEDS GENRE"], { genre: "Fiction", subgenre: "Science Fiction", author: ["Michael J. Dodge"] })];
  const s = second(rows, { 1: bare(1), 2: bare(2), 3: bare(3, ["genre"]), 4: bare(4), 6: bare(6) });
  let given = false; s.deps.suggested = { next: async () => given ? [] : (given = true, rows) };
  assert.equal(await applySuggested(s.deps), 3);
  assert.deepEqual(s.writes.map((m) => `${m.ownerId.split("/").pop()} ${m.key} ${m.value}`), ["1 genre Travel", "2 genre History", '6 author ["Michael J. Dodge"]', "6 genre Fiction", "6 subgenre Science Fiction"]);
  assert.ok(s.writes.every((m) => m.compareDigest === null));
  assert.deepEqual(s.saved[0].items.map((x: any) => x.reasons), [[], ["NEEDS AUTHOR"], [], ["NEEDS GENRE"], []]); assert.deepEqual(s.saved[0].gone, [5]);
});
