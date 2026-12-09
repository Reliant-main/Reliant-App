// Reliant Tickets sidebar: the current show for one app, next to the live page.
// Sales and buyer numbers, payment status (waiting / paid / failed), Print another chit, and each buyer's history
// on the same app (usernames differ between apps, so history never mixes apps).
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const money = v => v == null || v === "" ? "—" : "$" + Number(v).toFixed(2);
const APP = { TT: "TikTok", WN: "Whatnot", EB: "eBay" };
const POLL_MS = 3000, QUIET_S = 90, WAITING_S = 30 * 60, CHECKIN_LATE_S = 75, PAY_WINDOW_S = 300, ALERT_KEEP_MS = 30 * 60 * 1000;

let pstat = null;   // this computer's studio, chit printing and what printed
let plat = "TT", soundOn = false, data = null, buyerView = null, dismissed = {}, failedSeen = null, readerWasBad = false, busy = false;

const api = msg => chrome.runtime.sendMessage({ ...msg, platform: plat }).then(r => {
  if (!r || r.ok === false) throw new Error((r && r.error) || "The Ticket System didn't answer.");
  return r;
});

// ---- payment status, in plain words ----
function payState(s) {
  const st = (s.status || "").toLowerCase();
  if (st === "cancelled" || st === "canceled") return { cls: "fail", text: plat === "TT" ? "Payment failed" : "Cancelled", failed: true };
  if (st === "awaiting_payment") return { cls: "wait", text: "Waiting", waiting: true };
  if (st === "paid" || st === "completed" || st === "pending_fulfillment" || st === "shipped") return { cls: "paid", text: "Paid" };
  return { cls: "none", text: "Sold" };
}
const since = iso => (Date.now() - Date.parse(iso)) / 1000;
const clock = s => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const ago = s => s < 60 ? Math.max(0, Math.round(s)) + "s" : Math.round(s / 60) + " min";
const timeOf = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
// a plain date (2026-12-04) is a calendar day, not a moment, so it isn't shifted by the time zone
const dateOf = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ""); const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(iso); return d.toLocaleDateString([], { month: "short", day: "numeric" }); };

// ---- sound (off unless turned on) ----
let ac = null;
function beep() {
  if (!soundOn) return;
  try {
    ac = ac || new AudioContext();
    [0, .45, .9].forEach(t => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = "square"; o.frequency.value = 220;
      g.gain.setValueAtTime(.07, ac.currentTime + t); g.gain.exponentialRampToValueAtTime(.0001, ac.currentTime + t + .3);
      o.connect(g).connect(ac.destination); o.start(ac.currentTime + t); o.stop(ac.currentTime + t + .3);
    });
  } catch {}
}

// ---- drawing ----
function drawStatus() {
  const box = $("status");
  if (!data) { box.className = "status"; box.textContent = "Connecting…"; return; }
  const app = APP[plat], show = data.show, sales = data.sales || [];
  const live = sales.filter(s => !payState(s).failed);
  const showLine = show ? `${app} show started ${timeOf(show.started)} · ${data.buyers} buyers · ${live.length} sales`
    : data.waiting_new ? `New ${app} show · the first sale gets buyer #1` : `No ${app} show in the last 8 hours`;
  let cls = "ok", head;
  if (data.source === "page") {
    const r = data.reader;
    const hb = r ? since(r.updated_at) : null, heard = r && r.feed_seen_at ? since(r.feed_seen_at) : null;
    // Red only for real failures (live page not found, sales stopped mid-show). Waiting for the first sale is yellow.
    if (!r || hb > 30 * 60) { cls = show ? "warn" : ""; head = `${app} page reader isn't running`; }
    else if (hb > CHECKIN_LATE_S) { cls = "bad"; head = `Can't find the ${app} live page (last seen ${ago(hb)} ago)`; }
    else if (heard == null || heard > WAITING_S) { cls = "warn"; head = `Waiting for sales information from the ${app} page`; }
    else if (heard > QUIET_S) { cls = "bad"; head = `Stopped reading sales from the ${app} page ${ago(heard)} ago`; }
    else if (r.feed_missing > 0) { cls = "warn"; head = `${r.feed_missing} sale${r.feed_missing === 1 ? "" : "s"} still on the way (resending)`; }
    else if (r.page_visible === false) { cls = "warn"; head = `The ${app} tab is hidden, so Chrome may slow it down`; }
    else head = `Hearing ${app} (${ago(heard)} ago)`;
    if (cls === "bad") head += " — use one lot per purchase until this turns green";
    const bad = cls === "bad";
    if (bad && !readerWasBad) beep();
    readerWasBad = bad;
  } else {
    head = `${app} sales come from ${app}'s own connection`;
  }
  box.className = "status " + cls;
  box.innerHTML = `${esc(head)}<span class="sub">${esc(showLine)}</span>`;
}

// Payment alerts now live in the sales themselves: a waiting sale shows its countdown on its own row,
// and a sale whose payment didn't clear moves to the red list at the bottom (kept for the whole show).
function drawAlerts() {}

const HISTORY = 6;   // sales shown under the latest one
const waitText = at => { const w = since(at); return w > PAY_WINDOW_S ? "Waiting " + clock(w) : "Waiting " + clock(w) + " / 5:00"; };
function payChip(s, p) {
  if (!p.waiting) return `<span class="chip ${p.cls}">${p.text}</span>`;
  return `<span class="chip wait" data-wait="${esc(s.at)}">${waitText(s.at)}</span>`;
}
function printBtn(s, big) {
  return `<button class="print" data-print="${s.id}" ${s.reprint ? "disabled" : ""} title="Print another chit for this sale">${s.reprint ? "Sent…" : "Print"}</button>`;
}
// long usernames shrink to fit one line (down to 13px), then cut off with "…"
function fitNames() {
  document.querySelectorAll("#latest .u, ol.sales .u").forEach(el => {
    el.style.fontSize = "";
    let px = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth && px > 13) { px -= 1; el.style.fontSize = px + "px"; }
  });
}
function saleRow(s, failedList) {
  const p = payState(s);
  const who = s.user ? esc(s.user) : `<span class="bad">Buyer not shown yet</span>`;
  const books = s.books ? esc(s.books) : `<span class="dim">no book scanned yet</span>`;
  return `<li class="${p.failed ? "cancel" : ""}" data-buyer="${s.buyer_id ?? ""}" title="Show this buyer's history">
    ${failedList ? `<button class="ack" data-ack="${s.id}" title="Seen it: take this off the list">Acknowledge</button>` : printBtn(s)}
    <span class="num ${s.num ? "" : "q"}">${s.num ? "#" + esc(s.num) : "?"}</span>
    <span class="u">${who}</span>
    <span class="right"><span class="price">${money(s.price)}</span>${failedList ? "" : payChip(s, p)}</span>
    <span class="meta"><span class="when">${timeOf(s.at)}</span>${s.order ? `<span class="ord">Order ${esc(s.order)}</span>` : ""}</span>
    <span class="meta">${failedList ? books : chitState(s) + " · " + books}</span>
  </li>`;
}
function drawSales() {
  const all = (data && data.sales) || [];
  const ok = all.filter(s => !payState(s).failed), failed = all.filter(s => payState(s).failed && !dismissed[s.id]);
  const top = ok[0];
  $("latestBox").hidden = !top;
  if (top) {
    const p = payState(top);
    $("latest").innerHTML = `<div class="latest" data-buyer="${top.buyer_id ?? ""}" title="Show this buyer's history">
      ${printBtn(top, true)}
      <span class="u">${top.user ? esc(top.user) : '<span class="bad">Buyer not shown yet</span>'}</span>
      <span class="bn">${top.num ? "#" + esc(top.num) : "?"}</span>
      <span class="right"><span class="price">${money(top.price)}</span>${payChip(top, p)}</span>
      <span class="meta"><span class="when">${timeOf(top.at)}</span>${top.order ? `<span class="ord">Order ${esc(top.order)}</span>` : ""} · ${chitState(top)}</span>
      <span class="meta">${top.books ? esc(top.books) : '<span class="dim">no book scanned yet</span>'}</span>
    </div>`;
  }
  const rest = ok.slice(1, 1 + HISTORY);
  $("listLbl").hidden = !rest.length;
  $("listLbl").textContent = ok.length > 1 + HISTORY ? `Before that (last ${HISTORY} of ${ok.length - 1})` : "Before that";
  $("sales").innerHTML = rest.map(s => saleRow(s)).join("") || (top ? "" : `<li class="empty" style="display:block;cursor:default">No sales yet for this show.</li>`);
  $("failBox").hidden = !failed.length;
  $("failLbl").textContent = `Payments that didn't clear (${failed.length})`;
  $("fails").innerHTML = failed.map(s => saleRow(s, true)).join("");
  fitNames();
}

function drawBuyer() {
  const box = $("buyerBox");
  if (!buyerView) { box.hidden = true; $("listBox").hidden = false; return; }
  $("listBox").hidden = true; box.hidden = false;
  const b = buyerView;
  if (b.loading) { box.innerHTML = `<button id="back">← Back to sales</button><p class="empty">Loading…</p>`; return; }
  if (b.error) { box.innerHTML = `<button id="back">← Back to sales</button><p class="empty bad">${esc(b.error)}</p>`; return; }
  const live = b.this_show.filter(s => !payState(s).failed);
  const spent = live.reduce((t, s) => t + Number(s.price || 0), 0);
  const pastBooks = b.past.reduce((t, p) => t + Number(p.books), 0), pastSpent = b.past.reduce((t, p) => t + Number(p.spent), 0);
  box.innerHTML = `<button id="back">← Back to sales</button>
    <div class="card" style="margin-top:8px">
      <div class="buyerhead"><span class="num">#${esc(b.buyer.num)}</span><span><span class="u">${esc(b.buyer.user || "")}</span><br><span class="dim">${esc(b.buyer.display || "")} · ${APP[plat]}</span></span></div>
      <div class="lbl">This show: ${live.length} book${live.length === 1 ? "" : "s"} · ${money(spent)}</div>
      <table>${b.this_show.map(s => { const p = payState(s); return `<tr><td class="dim">${timeOf(s.at)}</td><td>${s.books ? esc(s.books) : '<span class="dim">no book scanned yet</span>'}</td><td class="r">${money(s.price)}<br><span class="chip ${p.cls}">${p.text}</span></td></tr>`; }).join("")}</table>
    </div>
    <div class="card">
      <div class="lbl">Earlier ${APP[plat]} shows${b.past.length ? `: ${b.past.length} show${b.past.length === 1 ? "" : "s"} · ${pastBooks} books · ${money(pastSpent)}` : ""}</div>
      ${b.past.length ? `<table>${b.past.map(p => `<tr><td>${dateOf(p.date)}</td><td class="r">${p.books} book${Number(p.books) === 1 ? "" : "s"}</td><td class="r">${money(p.spent)}</td></tr>`).join("")}</table>`
        : `<span class="dim">None yet. History builds from Ticket System shows, on ${APP[plat]} only.</span>`}
    </div>
    ${b.requests.length ? `<div class="card"><div class="lbl">Open requests</div>${b.requests.map(r => `<div>${esc(r.title || r.genre || "Request")}${r.author ? ` <span class="dim">by ${esc(r.author)}</span>` : ""}${r.note ? `<div class="note">${esc(r.note)}</div>` : ""}</div>`).join("")}</div>` : ""}
    ${b.events.length ? `<div class="card"><div class="lbl">Life events</div>${b.events.map(e => `<div>${esc(dateOf(e.date))} · ${esc(e.type || "")}${e.yearly ? " (every year)" : ""}${e.note ? `<div class="note">${esc(e.note)}</div>` : ""}</div>`).join("")}</div>` : ""}
    ${b.notes ? `<div class="card"><div class="lbl">Notes</div><div>${esc(b.notes)}</div></div>` : ""}`;
}

function drawPrintLine() {
  const el = $("printLine");
  if (!pstat) { el.className = "printline dim"; el.textContent = ""; return; }
  const where = pstat.studio ? pstat.studio + " · " : "";
  if (!pstat.printChits) { el.className = "printline dim"; el.textContent = `${where}This computer doesn't print chits (Settings below).`; return; }
  if (!pstat.helper.ok) { el.className = "printline bad"; el.textContent = `Chits are NOT printing: ${pstat.helper.error}`; return; }
  el.className = "printline ok";
  el.textContent = `${where}Chits print here on ${pstat.helper.name}` + (pstat.studio ? "" : " · pick this computer's studio in Settings");
}
// the chit's state for one sale, in plain words
function chitState(s) {
  const local = pstat && pstat.prints && pstat.prints[s.id];
  if (local && !local.ok) return `<span class="pr bad" title="${esc(local.error || "")}">Chit didn't print</span>`;
  if (s.printed || (local && local.ok)) return `<span class="pr ok">Printed ✓</span>`;
  if (since(s.at) < 20) return `<span class="pr wait">Printing…</span>`;
  return `<span class="pr wait">No chit yet</span>`;
}
async function refreshPrinter(force) {
  const r = await chrome.runtime.sendMessage({ type: "printerStatus", force: !!force }).catch(() => null);
  if (r && r.ok) pstat = r;
  drawPrintLine();
}
function drawAll() { drawStatus(); drawPrintLine(); drawAlerts(); if (!buyerView) drawSales(); drawBuyer(); }

// ---- data ----
async function showKey() {
  const { shows = {} } = await chrome.storage.local.get("shows");
  return shows[plat] && shows[plat].key || null;
}
async function poll() {
  if (busy || document.visibilityState !== "visible") return;
  busy = true;
  try {
    const [r] = await Promise.all([api({ type: "panel", show_key: await showKey() }), refreshPrinter()]);
    // a payment that just failed gets the sound once
    const failedNow = new Set((r.sales || []).filter(s => payState(s).failed).map(s => s.id));
    if (failedSeen && [...failedNow].some(id => !failedSeen.has(id))) beep();
    failedSeen = failedNow;
    data = r;
    drawAll();
  } catch (e) {
    $("status").className = "status bad";
    $("status").textContent = String(e.message || e);
  } finally { busy = false; }
}
async function openBuyer(id) {
  if (!id) return;
  buyerView = { loading: true }; drawBuyer();
  try { buyerView = await api({ type: "buyer", buyer_id: +id }); if (buyerView.error) buyerView = { error: buyerView.error }; }
  catch (e) { buyerView = { error: String(e.message || e) }; }
  drawBuyer();
}

// ---- actions ----
async function onListClick(e) {
  const ak = e.target.closest("button[data-ack]");
  if (ak) {
    e.stopPropagation();
    dismissed[ak.dataset.ack] = Date.now();
    await chrome.storage.session.set({ dismissed }).catch(() => {});
    drawSales(); return;
  }
  const pb = e.target.closest("button[data-print]");
  if (pb) {
    e.stopPropagation();
    pb.disabled = true; pb.textContent = "Printing…";
    const s = ((data && data.sales) || []).find(x => x.id === +pb.dataset.print);
    try {
      if (pstat && pstat.printChits && s) {
        // this computer prints: print it right here
        const r = await chrome.runtime.sendMessage({ type: "printAgain", platform: plat, sale: { id: s.id, num: s.num, user: s.user, price: s.price, at: s.at } });
        if (!r || !r.ok) throw new Error((r && r.error) || "didn't print");
        pb.textContent = "Printed ✓"; setTimeout(() => { pb.disabled = false; pb.textContent = "Print"; }, 2500);
      } else {
        await api({ type: "reprint", sale_id: +pb.dataset.print }); pb.textContent = "Sent";
      }
      setTimeout(poll, 500);
    } catch (err) { pb.disabled = false; pb.textContent = "Retry"; refreshPrinter(true); }
    return;
  }
  const li = e.target.closest("[data-buyer]");
  if (li && li.dataset.buyer) openBuyer(li.dataset.buyer);
}
["latest", "sales", "fails"].forEach(id => $(id).addEventListener("click", onListClick));
$("buyerBox").addEventListener("click", e => { if (e.target.id === "back") { buyerView = null; drawAll(); } });

$("plat").onchange = async () => {
  plat = $("plat").value; data = null; buyerView = null; failedSeen = null; readerWasBad = false;
  await chrome.storage.local.set({ panelPlat: plat }); drawAll(); poll();
};
$("sound").onclick = async () => { soundOn = !soundOn; await chrome.storage.local.set({ panelSound: soundOn }); drawSound(); if (soundOn) beep(); };
function drawSound() { $("sound").textContent = soundOn ? "Sound on" : "Sound off"; $("sound").classList.toggle("on", soundOn); }

const MODE_NOTE = { off: "The reader does nothing.", learn: "Records what the live page sends, so a reader can be built or fixed. Makes no tickets.", read: "Makes a ticket for each sale on the live page. TikTok: keep the LIVE dashboard showing on the Auction tab. eBay: keep the event's host dashboard open (the page with the #001, #002… listing rows)." };
async function drawMode() {
  const { mode = "off" } = await chrome.storage.local.get("mode");
  document.querySelectorAll("[data-mode]").forEach(b => b.classList.toggle("on", b.dataset.mode === mode));
  $("modeNote").textContent = MODE_NOTE[mode];
}
document.querySelectorAll("[data-mode]").forEach(b => b.onclick = async () => { await chrome.storage.local.set({ mode: b.dataset.mode }); drawMode(); });
$("newShow").onclick = async () => {
  if (!confirm(`Start a new ${APP[plat]} show? Buyer numbers start again at 1.`)) return;
  const tabs = await chrome.tabs.query({ url: plat === "TT" ? "https://*.tiktok.com/*" : plat === "WN" ? "https://*.whatnot.com/*" : "https://*.ebay.com/*" });
  let done = false;
  for (const t of tabs) { const r = await chrome.tabs.sendMessage(t.id, { type: "newShow", platform: plat }).catch(() => null); if (r && r.ok) done = true; }
  if (done) { data = { ...(data || {}), show: null, sales: [], buyers: 0, waiting_new: true }; buyerView = null; failedSeen = null; drawAll(); poll(); }
  alert(done ? "New show started. The next sale gets buyer #1." : `Open the ${APP[plat]} live page first, then try again.`);
};
chrome.storage.onChanged.addListener(ch => { if (ch.mode) drawMode(); if (ch.studio || ch.printChits || ch.label) drawSettings(); });

// ---- this computer: studio, chit printing, label size ----
async function drawSettings() {
  const st = await chrome.storage.local.get(["studio", "printChits", "label"]);
  $("studioSel").value = st.studio || "";
  $("printChits").checked = st.printChits !== false;
  const lb = st.label || { width: 2, height: 1, margin: 0.06, rotate: "none" };
  $("lbW").value = lb.width; $("lbH").value = lb.height; $("lbM").value = lb.margin; $("lbR").value = lb.rotate || "none";
  $("lbNote").textContent = st.label ? "This computer uses its own label size. The look of the chit is set in the Ticket System under Chit layout."
    : "Uses the Ticket System's label size. The look of the chit (layout, fonts, what prints) is set there under Chit layout.";
  refreshPrinter(true);
}
$("studioSel").onchange = async () => { await chrome.storage.local.set({ studio: $("studioSel").value }); };
$("printChits").onchange = async () => { await chrome.storage.local.set({ printChits: $("printChits").checked }); };
["lbW", "lbH", "lbM", "lbR"].forEach(id => $(id).onchange = async () => {
  const n = (v, d, lo, hi) => { const x = parseFloat(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  await chrome.storage.local.set({ label: { width: n($("lbW").value, 2, 1, 4), height: n($("lbH").value, 1, .5, 6), margin: n($("lbM").value, .06, 0, .5), rotate: $("lbR").value } });
});
$("lbReset").onclick = async () => { await chrome.storage.local.remove("label"); drawSettings(); };
$("testChit").onclick = async () => {
  $("testChit").disabled = true; $("testChit").textContent = "Printing…";
  const r = await chrome.runtime.sendMessage({ type: "printTest" }).catch(e => ({ ok: false, error: String(e) }));
  $("testChit").disabled = false; $("testChit").textContent = r && r.ok ? "Printed ✓ Print another test chit" : "Didn't print — try again";
  refreshPrinter(true);
};

// ---- start ----
(async () => {
  const st = await chrome.storage.local.get(["panelPlat", "panelSound"]);
  dismissed = (await chrome.storage.session.get("dismissed").catch(() => ({}))).dismissed || {};
  soundOn = st.panelSound === true;                    // off unless turned on
  // follow the app of the tab that's showing, if it's one of ours
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const u = (tab && tab.url) || "";
  plat = /tiktok\.com/.test(u) ? "TT" : /whatnot\.com/.test(u) ? "WN" : /ebay\.com/.test(u) ? "EB" : (st.panelPlat || "TT");
  $("plat").value = plat;
  drawSound(); drawMode(); drawSettings(); drawAll();
  poll();
  setInterval(poll, POLL_MS);
  setInterval(() => {                    // keeps the countdowns moving without redrawing the buttons
    if (!data) return; drawStatus();
    document.querySelectorAll("[data-wait]").forEach(c => { c.textContent = waitText(c.dataset.wait); });
  }, 1000);   // keeps the countdowns moving
  document.addEventListener("visibilitychange", poll);
})();
