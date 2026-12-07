// One reader per app. Each turns what the live page shows (feed messages or new page elements) into sales:
//   { event_id, buyer: { id?, username, display_name? } | null, price, title?, kind?, status?, at? }
// status: "awaiting_payment" | "paid" | "cancelled" (a sale is sent again when its status changes).
// A reader can also return { sales: [...], feed: { total } } when the data is the app's full sales list,
// so the extension knows it is still hearing the app and can check nothing was missed.
// Readers are built from "Learning" recordings of real shows and updated whenever an app changes its page.
(() => {
  const today = () => new Date().toLocaleDateString("en-CA");          // 2026-11-15
  const pathKey = re => { const m = location.pathname.match(re); return m ? m[1] : null; };
  const queryKey = name => new URLSearchParams(location.search).get(name);

  // TikTok seller dashboard (shop.tiktok.com/streamer/live/product/dashboard?session_id=...).
  // The dashboard keeps asking TikTok for this LIVE's auction results every few seconds. Each answer is the
  // whole list, newest first, with TikTok's own order number, so the same sale is never made twice.
  // Learned from the 11/16/2026 show, checked against the 11/16-11/19 shows.
  // order_status: 5 = auction won, order not made yet (no order number, ~2 s after the gavel; the order
  // number follows 3-7 s later, and now and then never comes), 2 = waiting for payment, 3 = paid, 4 = payment failed.
  // Each sale is keyed on the auction (product + the moment it ended), not TikTok's order number, so the chit
  // prints at the win and the same auction stays one ticket as it moves from 5 to 2 to 3.
  // Now and then an answer comes back with the buyer left blank (ttuid "0"); the next answer has it.
  const TT_FEED = /\/live_auction\/auction_result\/get/;
  const TT_STATUS = { 5: "awaiting_payment", 2: "awaiting_payment", 3: "paid", 4: "cancelled" };
  function ttKey(r) {
    const end = Number(r.auction_end_timestamp);
    if (Number.isFinite(end) && end > 0) return "A" + String(r.product_id || r.sku_id || "x").replace(/\W/g, "") + "-" + end;
    return r.order_id ? "O" + String(r.order_id).replace(/\W/g, "") : null;
  }
  function ttSale(r) {
    const key = r && ttKey(r);
    if (!key) return null;
    const uid = r.ttuid != null ? String(r.ttuid) : "";
    const named = uid && uid !== "0" && (r.user_display_id || r.user_name);
    const price = Number(String(r.selling_price ?? "").replace(/[^0-9.]/g, ""));
    const t = Number(r.auction_end_timestamp || r.order_create_time);
    return {
      event_id: key,
      buyer: named ? { id: uid, username: r.user_display_id || r.user_name, display_name: r.user_name || null } : null,
      price: Number.isFinite(price) ? price : null,
      title: r.product_name || null,
      kind: "auction",
      status: TT_STATUS[r.order_status] || (r.is_payment_successful ? "paid" : "awaiting_payment"),
      at: t > 1e12 ? new Date(t).toISOString() : undefined,
    };
  }

  // TikTok LIVE giveaways: when a giveaway ends, the dashboard asks TikTok for its winners
  // (/api/v1/draw/manage/winner_list?activity_id=...). Learned from the 11/19/2026 show ("PagePeach won the giveaway").
  // Each winner becomes a $0 "giveaway" ticket (one per giveaway + winner), so the chit prints and Book Spotlight
  // saves the book to Fulfillment's giveaways. TikTok only gives the winner's display name here.
  const TT_WINNERS = /\/draw\/manage\/winner_list/;
  function ttWinners(text, url) {
    let j;
    try { j = JSON.parse(text); } catch { return []; }
    if (!j || j.code !== 0 || !j.data || !Array.isArray(j.data.winners)) return [];
    let act = "";
    try { act = new URL(url, location.href).searchParams.get("activity_id") || ""; } catch {}
    return j.data.winners.map(w => {
      const uid = w && w.user_id != null ? String(w.user_id) : "";
      if (!uid || uid === "0") return null;
      const name = w.nick_name || w.unique_id || null;
      return {
        event_id: "G" + (String(act).replace(/\W/g, "") || "x") + "-" + uid.replace(/\W/g, ""),
        buyer: { id: uid, username: w.unique_id || name || ("tiktok-" + uid), display_name: name },
        price: 0,
        title: (w.winner_info && w.winner_info.incentive_name) || "Giveaway",
        kind: "giveaway",
        status: "paid",
      };
    }).filter(Boolean);
  }

  let wnLive = null;   // the Whatnot livestream the page is announcing (same id as Whatnot's official orders)

  // ---- eBay Live host dashboard: read the listing tiles ----
  const EB_HOST = /\/ebaylive\/host\/events\/([\w-]+)/;
  let ebSoldEl = null, ebSoldLook = 0;              // the "Sold (N)" label, found once and reused (looked for at most every 10 s)
  const ebText = el => (el ? (el.textContent || "").replace(/\s+/g, " ").trim() : "");
  function ebStatus(t) {
    t = String(t || "").toLowerCase();
    if (/unpaid|fail|declin|not paid/.test(t)) return "payment_failed";
    if (/cancel|refund|void/.test(t)) return "cancelled";
    if (/\bpaid\b/.test(t)) return "paid";
    return "awaiting_payment";                     // "Processing", or just won with no status yet
  }
  function ebWinner(tile) {
    // the winner label starts with 🏆; the leading bidder during the countdown starts with 💸 and is not a sale
    let lab = tile.querySelector('[class*="_soldLabel_"]');
    if (!lab || !/🏆/.test(lab.textContent || "")) {
      lab = [...tile.querySelectorAll("span, div")].find(e => e.children.length === 0 && /^\s*🏆/.test(e.textContent || "")) || null;
    }
    if (!lab || !/🏆/.test(lab.textContent || "")) return null;
    const name = (lab.getAttribute("title") || ebText(lab).replace(/^.*?🏆\s*/, "")).trim();
    return name || "";
  }
  function ebTile(tile, event) {
    const cb = tile.querySelector('input[data-testid^="checkbox-"]');
    const listing = cb ? String(cb.getAttribute("data-testid")).replace(/^checkbox-/, "") : "";
    const ordEl = tile.querySelector('input[data-testid="ordinal-id"]');
    const ord = ordEl ? String(ordEl.value || "").replace(/\D/g, "") : "";
    const titleEl = tile.querySelector('[class*="_title_"]') || tile.querySelector('img[alt]');
    const title = titleEl ? (titleEl.getAttribute && titleEl.tagName === "IMG" ? titleEl.getAttribute("alt") : ebText(titleEl)) : "";
    const statusText = ebText(tile.querySelector('[class*="_statusText_"]') || tile.querySelector('[class*="_statusPill_"]'));
    const winner = ebWinner(tile);
    const st = ebStatus(statusText);
    // a sale: a 🏆 winner, or (rarely) a paid/processing tile whose winner isn't shown (sent after 15 s, flagged "buyer missing")
    if (winner == null && !/paid|processing|unpaid|fail/i.test(statusText)) return null;
    const priceEl = tile.querySelector('[class*="_price_"]');
    const price = priceEl ? Number(ebText(priceEl).replace(/[^0-9.]/g, "")) : NaN;
    const id = /^\d{6,20}$/.test(listing) ? "L" + listing : ord ? "E" + String(event || "x").replace(/\W/g, "") + "-" + ord : null;
    if (!id) return null;
    return {
      event_id: id,
      buyer: winner ? { id: winner.toLowerCase(), username: winner, display_name: winner } : null,
      price: Number.isFinite(price) && priceEl ? price : null,
      title: title || null,
      kind: "auction",
      status: st,
    };
  }
  function ebRead() {
    if (window !== window.top || !EB_HOST.test(location.pathname) || !document.body) return [];
    const tiles = document.querySelectorAll('[data-testid="listing-tile"]');
    if (!tiles.length) return [];                 // dashboard not showing yet: not "hearing" eBay
    const event = pathKey(EB_HOST);
    const sales = [];
    for (const t of tiles) { const s = ebTile(t, event); if (s) sales.push(s); }
    // "Sold (89)" on the dashboard: eBay's own count of sold lots this show
    const SOLD = /^Sold\s*\((\d+)\)$/;
    if ((!ebSoldEl || !ebSoldEl.isConnected || !SOLD.test(ebText(ebSoldEl))) && Date.now() - ebSoldLook > 10000) {
      ebSoldEl = null; ebSoldLook = Date.now();
      for (const el of document.querySelectorAll("button, span, div, a, li")) {
        if (el.children.length <= 2 && SOLD.test(ebText(el))) { ebSoldEl = el; break; }
      }
    }
    const m = ebSoldEl && SOLD.exec(ebText(ebSoldEl));
    const total = m ? Number(m[1]) : null;
    return { sales, feed: { total: total != null ? total : sales.length } };
  }

  window.RPR_READERS = {
    WN: {
      name: "Whatnot",
      ready: true,
      // Whatnot's page announces every auction end with the winner (auction socket, topic "commerce:<livestream>"),
      // then "payment_succeeded" (with the order number) or "payment_failed". Learned from the 11/18-11/30 recordings.
      // The ticket is made at the gavel, so a buyer whose payment fails still gets a chit; Whatnot's official order
      // attaches to the same ticket when it arrives.
      showKey: () => "WN-" + (wnLive || pathKey(/\/live\/([\w-]+)/) || "page") + "-" + today(),
      fromData(kind, text, url) {
        if (kind !== "ws" || !/whatnot\.com\/services\/(auction|live)\//.test(url || "")) return [];
        if (!/"(auction_ended|payment_succeeded|payment_failed)"/.test(text)) return [];
        let m;
        try { m = JSON.parse(text); } catch { return []; }
        if (!Array.isArray(m) || m.length < 5) return [];
        const [, , topic, ev, payload] = m;
        if (!/^commerce:/.test(String(topic)) || !payload || !payload.product) return [];
        const p = payload.product, bid = p.highestBid || null, u = bid && bid.user;
        if (String(p.transactionType || "").toUpperCase() === "GIVEAWAY") return [];   // giveaways come from the official connection
        if (!bid || !bid.id || !u || !u.id) return [];                                 // ended with no bids: no sale
        const live = String(p.livestreamId || String(topic).slice(9));
        if (/^[0-9a-f-]{36}$/.test(live)) wnLive = live;
        const cents = p.soldPriceCents != null ? p.soldPriceCents : bid.priceCents != null ? bid.priceCents : bid.price && bid.price.amount;
        const status = ev === "payment_succeeded" ? "paid" : ev === "payment_failed" ? "payment_failed" : "awaiting_payment";
        return [{
          event_id: "B" + String(bid.id).replace(/[^\w]/g, "").slice(0, 60),
          buyer: { id: String(u.id), username: u.username || null, display_name: u.username || null },
          price: cents != null && isFinite(cents) ? Number(cents) / 100 : null,
          title: p.title || p.name || null,
          kind: "auction",
          status,
          livestream_id: wnLive,
          order_id: p.orderId ? String(p.orderId) : null,
          failed_note: ev === "payment_failed" ? String(payload.message || payload.error || "Payment failed").slice(0, 200) : null,
        }];
      },
      fromNode(node) { return []; },
    },
    TT: {
      name: "TikTok",
      ready: true,
      feedBased: true,                       // the extension warns when this app's sales list goes quiet
      onFeedPage: () => /\/streamer\/live\//.test(location.pathname),
      session: () => queryKey("session_id"),
      showKey: () => "TT-" + (queryKey("session_id") || pathKey(/@([\w.-]+)\/live/) || "page") + "-" + today(),
      fromData(kind, text, url) {
        if (TT_WINNERS.test(url || "")) return ttWinners(text, url);
        if (!TT_FEED.test(url || "")) return [];
        let j;
        try { j = JSON.parse(text); } catch { throw new Error("TikTok's auction results couldn't be read (the page may have changed)"); }
        if (!j || j.code !== 0) return [];
        if (!Array.isArray(j.auction_result_data)) throw new Error("TikTok's auction results look different (the page may have changed)");
        const sales = j.auction_result_data.map(ttSale).filter(Boolean);
        const total = Number(j.total_result_count);
        return { sales, feed: { total: Number.isFinite(total) ? total : sales.length } };
      },
      fromNode(node) { return []; },
    },
    EB: {
      name: "eBay",
      ready: true,
      feedBased: true,
      keepOpen: "Keep the event's host dashboard open (the page with the #001, #002… listing rows).",
      // eBay Live host dashboard (ebay.com/ebaylive/host/events/<event>?tab=dashboard). eBay's page data has no
      // winner in it, so this reader reads the listing tiles themselves, once a second. Learned from the
      // 11/17-12/07 recordings. A tile looks like: "PAID #097 - title $2.00 🏆 lilacgirls PAID 1 bid".
      //   while bidding:   "$5.00 💸 lilacgirls ⏰ 3s 4 bids"   (leading bidder, not a sale yet)
      //   at the gavel:    "$5.00 🏆 lilacgirls 4 bids"         → ticket made now (waiting for payment)
      //   then:            "PROCESSING" → "PAID"                  → the same ticket is updated
      //   no bids:         "No bids 10s Restart"                 → no sale
      // Each sale is keyed on eBay's own listing number (from the tile's checkbox), so a lot never makes two tickets.
      session: () => pathKey(EB_HOST),
      onFeedPage: () => EB_HOST.test(location.pathname),
      poll: () => ebRead(),
      snapshot() {
        if (!/\/ebaylive\//.test(location.pathname) || !document.body) return "";
        const rows = [...document.querySelectorAll('[aria-roledescription="sortable"]')]
          .map(el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()).filter(t => /#\d{1,4}\b/.test(t));
        const lines = (document.body.innerText || document.body.textContent || "").split("\n").map(t => t.trim())
          .filter(t => t && t.length < 200 && /🏆|\bwon\b|\bsold\b|winner|\bbids?\b|unpaid|awaiting/i.test(t));
        const out = (rows.length ? "ROWS\n" + rows.join("\n") + "\n" : "") + (lines.length ? "LINES\n" + [...new Set(lines)].join("\n") : "");
        return out.slice(0, 7900);
      },
      showKey: () => "EB-" + (pathKey(EB_HOST) || pathKey(/\/live\/(?:[\w-]+\/)?([\w-]+)/) || pathKey(/\/([\w-]+)\/?$/) || "page") + "-" + today(),
      fromData(kind, text, url) { return []; },
      fromNode(node) { return []; },
    },
  };
})();
