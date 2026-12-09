// Sends what the pages find to the Reliant Ticket System, using this computer's connection code,
// and prints each new sale's chit on this computer's chit printer (the Reliant Chit Printer program).
// Printing happens here in the background, so a hidden tab or a minimized window doesn't slow it down.
importScripts("chit-render.js");

const URL_IN = "https://vmpysxfmfyvwheqbuicj.supabase.co/functions/v1/page-reader";
const HELPER = "http://127.0.0.1:17861";

// ---- this computer's settings (set once: studio, and whether it prints chits) ----
async function settings() {
  const s = await chrome.storage.local.get(["studio", "printChits", "label"]);
  return { studio: s.studio || "", printChits: s.printChits !== false, label: s.label || null };
}

async function post(body, timeoutMs = 0) {
  const { code, endpoint } = await chrome.storage.local.get(["code", "endpoint"]);   // "endpoint" is only set when testing
  if (!code) throw new Error("Not connected yet. Paste a connection code.");
  const { studio } = await settings();
  const r = await fetch(endpoint || URL_IN, { method: "POST", headers: { "content-type": "application/json", "x-reader-code": code },
                                               body: JSON.stringify(studio ? { ...body, studio } : body),
                                               signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "The Ticket System didn't answer (" + r.status + ")");
  return j;
}
async function bump(field, n = 1, extra = {}) {
  const { stats = {} } = await chrome.storage.local.get("stats");
  stats[field] = (stats[field] || 0) + n;
  Object.assign(stats, extra, { at: Date.now() });
  await chrome.storage.local.set({ stats });
}
async function fail(msg) { await bump("errors", 1, { lastError: msg, lastErrorAt: Date.now() }); }

// ---- the chit printer program on this computer ----
let helper = { at: 0, ok: false };
async function helperStatus(force) {
  if (!force && Date.now() - helper.at < 20000) return helper;
  try {
    const r = await fetch(HELPER + "/status", { cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (r.status === 403) helper = { at: Date.now(), ok: false, error: "The Reliant Chit Printer on this computer needs its update (version 1.2 or newer) before the Page Reader can print." };
    else {
      const j = await r.json();
      // printing from the Page Reader needs Windows 1.2.0+ or Mac 1.1.0+ (older versions only take chits from the Ticket System page)
      const need = j && j.platform === "mac" ? [1, 1, 0] : [1, 2, 0];
      const v = String(j && j.version || "0").split(".").map(x => parseInt(x, 10) || 0);
      const cmp = need.map((n, i) => (v[i] || 0) - n).find(d => d !== 0) || 0, newEnough = cmp >= 0;
      helper = !(j && j.ok && j.app === "reliant-chit-printer")
        ? { at: Date.now(), ok: false, error: "Something else is answering where the Reliant Chit Printer should be." }
        : !newEnough
        ? { at: Date.now(), ok: false, error: `The Reliant Chit Printer on this computer is version ${j.version} and needs its update (${need.join(".")}) before the Page Reader can print.` }
        : { at: Date.now(), ok: true, name: j.printer || "chit printer", version: j.version };
    }
  } catch { helper = { at: Date.now(), ok: false, error: "The Reliant Chit Printer isn't running on this computer." }; }
  return helper;
}

// the saved chit layout (the same one the Ticket System prints with), with this computer's label size
const CHIT_DEFAULT = {
  width: 2, height: 1, margin: 0.06, layout: "grid", numFont: "Arial Black", textFont: "Arial", fit: true,
  number: { show: true, size: 36, bold: true }, user: { show: true, size: 9, bold: true, lines: 2 },
  price: { show: true, size: 13, bold: true }, title: { show: true, size: 7, bold: false, lines: 1 },
  date: { show: true, size: 6.5, bold: false, format: "datetime" }, border: false,
};
let lookCache = { at: 0, look: null };
async function chitLook() {
  if (!lookCache.look || Date.now() - lookCache.at > 60000) {
    try { const j = await post({ type: "layout" }); lookCache = { at: Date.now(), look: j.look || {} }; }
    catch (e) { if (!lookCache.look) lookCache = { at: 0, look: {} }; }
  }
  const v = lookCache.look || {}, d = JSON.parse(JSON.stringify(CHIT_DEFAULT));
  for (const k of Object.keys(d)) { if (v[k] == null) continue; d[k] = typeof d[k] === "object" ? { ...d[k], ...v[k] } : v[k]; }
  const { label } = await settings();
  return label ? { ...d, ...label } : d;
}
function fmtDate(t, f) {
  const d = t ? new Date(t) : new Date();
  const two = n => String(n).padStart(2, "0"), hm24 = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const md = `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;
  if (f === "datetime24") return `${md}, ${hm24}`;
  if (f === "time24") return hm24;
  if (f === "time") return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (f === "date") return md;
  return d.toLocaleString([], { month: "numeric", day: "numeric", year: "2-digit", hour: "numeric", minute: "2-digit" });
}
const money = v => v == null || v === "" || !Number.isFinite(Number(v)) ? "" : "$" + Number(v).toFixed(2);

// what printed (or didn't), per sale, for the sidebar
async function markPrint(saleId, rec) {
  if (!saleId) return;
  const { prints = {} } = await chrome.storage.session.get("prints");
  prints[saleId] = { ...rec, at: Date.now() };
  const keys = Object.keys(prints);
  if (keys.length > 400) for (const k of keys.sort((a, b) => prints[a].at - prints[b].at).slice(0, keys.length - 400)) delete prints[k];
  await chrome.storage.session.set({ prints });
}

// Sales go to the Ticket System one at a time, in the order the page reader sends them (oldest first).
// A new buyer's number is given when their first sale arrives, so sending several at once let them arrive
// in any order (show 235: a 6-sale backlog sent together came back numbered 1, 4, 3, 5, 5, 2).
// Each one waits at most 20 s, so one slow request can't hold up the rest.
let saleChain = Promise.resolve();
function postSale(msg) {
  const job = saleChain.then(() => post(msg, 20000));
  saleChain = job.catch(() => {});
  return job;
}

// One chit at a time, in the order sales come in.
let chain = Promise.resolve();
function printChit(d, opts = {}) {
  const job = chain.then(() => doPrint(d, opts));
  chain = job.catch(() => {});
  return job;
}
async function doPrint(d, { claim = false, force = false } = {}) {
  const st = await settings();
  if (!st.printChits && !force) return { skipped: true };
  if (claim && d.sale_id) {
    // the first computer to claim a sale prints it (a backup printer in the Ticket System checks the same way)
    const c = await post({ type: "claim", platform: d.platform, sale_id: d.sale_id });
    if (!c.claimed) return { already: true };
  }
  try {
    let h = await helperStatus();
    if (!h.ok) h = await helperStatus(true);
    if (!h.ok) throw new Error(h.error);
    const look = await chitLook();
    const art = await RelChit.render(look, {
      number: d.num != null ? "#" + d.num : "?", user: d.user || "No buyer",
      price: d.giveaway ? "GIVEAWAY" : money(d.price), title: d.title || "",
      date: fmtDate(d.at, look.date && look.date.format), cancelled: !!d.cancelled,
      unpaid: d.status === "payment_failed" || d.status === "cancelled", order: d.order != null ? String(d.order) : "",
    });
    const r = await fetch(HELPER + "/print", { method: "POST", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ png: art.png, width: art.width, height: art.height }), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || "The chit printer didn't print it.");
    await markPrint(d.sale_id, { ok: true });
    await bump("printed", 1);
    return { ok: true };
  } catch (e) {
    const msg = String(e.message || e);
    helper.at = 0;
    if (claim && d.sale_id) await post({ type: "unclaim", platform: d.platform, sale_id: d.sale_id }).catch(() => {});
    await markPrint(d.sale_id, { ok: false, error: msg });
    await fail("Chit didn't print: " + msg);
    throw e;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    try {
      if (msg.type === "panel" || msg.type === "buyer" || msg.type === "reprint") { reply({ ok: true, ...(await post(msg)) }); return; }
      if (msg.type === "hello") { reply({ ok: true, ...(await post({ type: "hello" })) }); return; }
      if (msg.type === "printerStatus") {
        const st = await settings(), h = await helperStatus(!!msg.force);
        const { prints = {} } = await chrome.storage.session.get("prints");
        reply({ ok: true, studio: st.studio, printChits: st.printChits, label: st.label, helper: h, prints });
        return;
      }
      if (msg.type === "printAgain" || msg.type === "printTest") {
        const s = msg.sale || { num: 12, user: "pagesandpeonies", price: 12, at: new Date().toISOString(), order: 17 };
        await printChit({ ...s, sale_id: msg.type === "printAgain" ? s.id : null, platform: msg.platform }, { force: true });
        reply({ ok: true });
        return;
      }
      if (msg.type === "capture") { const j = await post(msg); await bump("captures", j.stored || 0, j.full ? { lastError: "Learning limit reached for this hour" } : {}); }
      else if (msg.type === "sale") {
        const j = await postSale(msg);
        if (j.skipped) await bump("skipped", 1, { lastSkip: j.skipped });
        else if (msg.update) await bump("updates", 1, msg.status === "cancelled" ? { lastSale: `Payment failed: ${msg.buyer && msg.buyer.username || "buyer"} · $${msg.price ?? "?"}` } : {});
        else {
          await bump("sales", 1, { lastSale: `Buyer #${j.buyer_number ?? "?"} · ${msg.buyer && msg.buyer.username || "buyer not shown yet"} · $${msg.price ?? "?"}` });
          // a new sale: print its chit here (a failed payment still gets one, so the lot stays organized)
          if (j.sale_id && msg.status !== "cancelled") {
            printChit({ sale_id: j.sale_id, platform: msg.platform, num: j.buyer_number, user: msg.buyer && (msg.buyer.username || msg.buyer.display_name),
                        price: msg.price, at: msg.at, giveaway: msg.kind === "giveaway", order: j.order_no }, { claim: true }).catch(() => {});
          }
        }
      }
      else if (msg.type === "heartbeat") {
        const st = await settings(), h = st.printChits ? await helperStatus() : null;
        const j = await post({ ...msg, printer: { on: st.printChits, ok: !!(h && h.ok), name: h && h.name || null } });
        await bump("checkins", 1, { lastCheckin: Date.now(), missing: (j.missing || []).length });
        reply({ ok: true, missing: j.missing || [] });
        return;
      }
      else if (msg.type === "error") await fail(`${msg.platform} reader: ${msg.message}`);
      reply({ ok: true });
    } catch (e) { await fail(String(e.message || e)); reply({ ok: false, error: String(e.message || e) }); }
  })();
  return true;
});
