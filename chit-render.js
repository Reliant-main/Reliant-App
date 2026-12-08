// Reliant chit drawing: one engine for every place that prints a chit (the Ticket System page and the
// Reliant Page Reader extension), so a chit looks the same wherever it prints.
// The extension keeps an identical copy (extension/chit-render.js); change both together.
//
// Draws straight onto a canvas at the chit printer's 203 dots per inch, in pure black and white.
// "Fill the label" (fit, on by default): every piece of text is sized to fill its part of the label,
// so there's no empty space and nothing is cut off. With fit off, the sizes in the layout are the
// largest each piece may be, and it only gets smaller when it wouldn't fit.
//
//   const out = await RelChit.render(look, data)    // look: the saved chit layout + this computer's label
//   out.png (base64), out.width / out.height (inches, as the printer gets the page), out.canvas
//   data: { number: "#12", user, price: "$5.00", title, date, unpaid, books }   (unpaid: the payment didn't clear; "cancelled" is read the same way; order: order number, shown on lots)   (books: how many books in the lot; 2+ prints as a small raised number by the buyer #, grid layout)
(function (root) {
  const DPI = 203;
  const IN = v => v * DPI, PT = v => v / 72 * DPI;
  const fam = f => `'${f || "Arial"}', Arial, Helvetica, sans-serif`;

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
    const c = document.createElement("canvas"); c.width = w; c.height = h; return c;
  }

  function measurer(g) {
    return function (text, font, weight, px) {
      g.font = `${weight} ${px}px ${fam(font)}`;
      const m = g.measureText(text);
      const asc = m.actualBoundingBoxAscent != null ? m.actualBoundingBoxAscent : px * .8;
      const desc = m.actualBoundingBoxDescent != null ? m.actualBoundingBoxDescent : px * .2;
      return { w: m.width, asc, desc };
    };
  }

  // One line of text, as large as fits in w × h (no larger than cap).
  function fitLine(M, text, font, weight, w, h, cap) {
    if (!text || w <= 4 || h <= 4) return null;
    const m = M(text, font, weight, 100);
    const ink = Math.max(1, m.asc + m.desc);
    let px = Math.min(h * 100 / ink, w * 100 / Math.max(1, m.w));
    if (cap) px = Math.min(px, cap);
    px = Math.max(6, Math.floor(px * 10) / 10);
    const r = M(text, font, weight, px);
    return { text, px, w: r.w, asc: r.asc, desc: r.desc, h: r.asc + r.desc, font, weight };
  }

  // Break text into lines no wider than w at size px (long words are broken mid-word).
  function wrap(M, text, font, weight, px, w, wholeWords) {
    const words = String(text).split(/\s+/).filter(Boolean), lines = [];
    let cur = "";
    const push = word => {
      if (M(word, font, weight, px).w <= w) return word;
      if (wholeWords) { lines.push(word); lines.bad = true; return ""; }
      // break after . _ - where possible (pages.and_peonies → "pages.and_" / "peonies"), mid-word only if a piece is still too long
      let part = "";
      for (const piece of word.match(/[^._\-]+[._\-]*|[._\-]+/g) || [word]) {
        if (M(part + piece, font, weight, px).w <= w) { part += piece; continue; }
        if (part) { lines.push(part); part = ""; }
        for (const ch of Array.from(piece)) {
          if (part && M(part + ch, font, weight, px).w > w) { lines.push(part); part = ch; } else part += ch;
        }
      }
      return part;
    };
    for (const word of words) {
      const t = cur ? cur + " " + word : word;
      if (M(t, font, weight, px).w <= w) { cur = t; continue; }
      if (cur) lines.push(cur);
      cur = push(word);
    }
    if (cur) lines.push(cur);
    return lines;
  }

  // Several lines (up to max), as large as fits in w × h. The last line gets "…" if it still doesn't fit at the smallest size.
  function fitWrapped(M, text, font, weight, w, h, maxLines, cap) {
    if (!text || w <= 4 || h <= 4) return null;
    const LH = 1.08, READABLE = 22;   // about 8 pt: below this, splitting a long name mid-word reads better
    const search = whole => {
      let lo = 6, hi = Math.max(6, Math.min(cap || 999, h)), got = null;
      for (let i = 0; i < 22; i++) {
        const px = (lo + hi) / 2;
        const lines = wrap(M, text, font, weight, px, w, whole);
        if (!lines.bad && lines.length <= maxLines && lines.length * px * LH <= h) { got = { px, lines }; lo = px; } else hi = px;
      }
      return got;
    };
    let best = search(true);
    if (!best || best.px < READABLE) { const split = search(false); if (split && (!best || split.px > best.px * 1.15)) best = split; }
    if (!best) {
      const px = 6, lines = wrap(M, text, font, weight, px, w).slice(0, maxLines);
      let last = lines[lines.length - 1] || "";
      while (last.length > 1 && M(last + "…", font, weight, px).w > w) last = last.slice(0, -1);
      lines[lines.length - 1] = last + "…";
      best = { px, lines };
    }
    const px = Math.floor(best.px * 10) / 10;
    // a single line that fits easily keeps its real ink height, so it can sit tight in its box
    const ms = best.lines.map(l => M(l, font, weight, px));
    const height = best.lines.length === 1 ? ms[0].asc + ms[0].desc : best.lines.length * px * LH;
    return { lines: best.lines, px, w: Math.max(...ms.map(m => m.w)), h: height, asc: ms[0].asc, desc: ms[0].desc, font, weight, LH };
  }

  function drawLine(g, t, x, top, opts) {
    if (!t) return;
    g.font = `${t.weight} ${t.px}px ${fam(t.font)}`;
    g.textBaseline = "alphabetic";
    g.textAlign = "left";
    g.fillText(t.text, x, top + t.asc);
    if (opts && opts.underline) {
      const y = top + t.asc + Math.max(2, t.px * .08), th = Math.max(2, t.px * .06);
      g.fillRect(x, y, t.w, th);
    }
  }
  // boxW: center each line across a box that wide (0 = left-aligned)
  function drawWrapped(g, t, x, top, boxW) {
    if (!t) return;
    g.font = `${t.weight} ${t.px}px ${fam(t.font)}`;
    g.textBaseline = "alphabetic";
    const lx = l => boxW ? x + Math.max(0, (boxW - g.measureText(l).width) / 2) : x;
    if (t.lines.length === 1) { g.fillText(t.lines[0], lx(t.lines[0]), top + t.asc); return; }
    t.lines.forEach((l, i) => g.fillText(l, lx(l), top + t.px * (.88 + i * t.LH)));
  }

  function layOut(g, look, d) {
    const M = measurer(g);
    const W = IN(+look.width || 2), H = IN(+look.height || 1), mg = IN(Math.max(0, +look.margin || 0));
    const cx = mg + IN(.02), cy = mg, cw = W - 2 * cx, ch = H - 2 * cy, gap = IN(.04);
    const fit = look.fit !== false;
    const on = k => look[k] && look[k].show;
    const wt = k => (look[k] && look[k].bold ? (k === "number" ? 900 : 800) : 400);
    const cap = k => (fit ? 0 : PT(+(look[k] && look[k].size) || 10));
    const numFont = look.numFont, txt = look.textFont;
    const ticket = look.layout === "ticket", stacked = look.layout === "stacked";
    const number = on("number") ? (ticket ? String(d.number || "").replace(/^#/, "") : String(d.number || "")) : "";
    const user = on("user") ? String(d.user || "") : "";
    const price = on("price") ? String(d.price || "") : "";
    const title = on("title") && d.title ? String(d.title) : "";
    const dateText = on("date") ? String(d.date || "") : "";   // a chit never says CANCELLED; a payment that didn't clear gets the warning sign (grid)
    const uLines = Math.max(1, +(look.user && look.user.lines) || 2), tLines = Math.max(1, +(look.title && look.title.lines) || 1);
    const ops = [];

    // bottom lines (title, date) are shared by every layout, full width of their column
    function bottom(x, w, yTop, yBot) {
      let y = yBot;
      const dt = dateText ? fitLine(M, dateText, txt, wt("date"), w, Math.min(ch * .24, (yBot - yTop) * .35), cap("date")) : null;
      if (dt) { y -= dt.h; const yd = y; ops.push(c => drawLine(c, dt, x, yd)); y -= gap * .6; }
      const tt = title ? fitWrapped(M, title, txt, wt("title"), w, Math.min(ch * (tLines > 1 ? .34 : .2), (y - yTop) * .45), tLines, cap("title")) : null;
      if (tt) { y -= tt.h; const yy = y; ops.push(c => drawWrapped(c, tt, x, yy)); y -= gap * .6; }
      return y;   // what's left above them ends here
    }

    if (look.layout === "grid") {
      // grid (Dec 2026 sketch), no lines, just spacing:
      //   | buyer # |  username (across)    |
      //   |         |  date      | [slot 1] |
      //   |  price  |  time      | [slot 2] |
      // Right side: the top slot shows a warning sign when the payment didn't clear; the bottom slot holds the logo (an "R" for now). Room for a QR code later.
      // look.grid tunes the proportions (fractions of the label); anything missing uses the default
      const G = look.grid || {}, gv = (k, dflt, lo, hi) => Math.min(hi, Math.max(lo, +G[k] || dflt));
      const lw = cw * gv("left", .32, .15, .6), mw = cw * gv("mid", .40, .15, .7), g2 = gap * 1.5;
      const mx = cx + lw + g2, rx = cx + lw + mw + g2;
      const rowU = ch * gv("top", .36, .15, .7), rowD = (ch - rowU) / 2;
      const split = gv("split", .58, .3, .8);
      const num = number.replace(/^#/, "");
      // order number at the bottom of the left column: on lots (2+ books) it prints white on a black bar,
      // so a multi-book order stands out; on single books only when look.grid.orderAll is on
      const books = Math.floor(+d.books || 0), lot = books >= 2;
      const orderT = d.order && (lot || G.orderAll) ? String(d.order) : "";
      const mid = G.center !== false;
      const cX = (t, x, w) => mid ? x + Math.max(0, (w - t.w) / 2) : x;
      let nH, pH, oH = 0;
      if (orderT) { oH = ch * gv("order", .2, .12, .35); nH = (ch - oH) * split; pH = ch - oH - nH; }
      else { nH = ch * (price ? split : 1); pH = ch - nH; }
      const nt = num ? fitLine(M, num, numFont, wt("number"), lw, nH - gap, cap("number")) : null;
      const pt = price ? fitLine(M, price, txt, wt("price"), lw, orderT ? pH - gap * .5 : ch * (num ? Math.min(.5, 1 - split - .08) : .5), cap("price")) : null;
      if (nt) ops.push(c => drawLine(c, nt, cX(nt, cx, lw), mid ? cy + Math.max(0, (nH - nt.h) / 2) : cy));
      if (pt) ops.push(c => drawLine(c, pt, cX(pt, cx, lw), orderT ? cy + nH + Math.max(0, (pH - pt.h) / 2) : (mid ? cy + nH + Math.max(0, (pH - pt.h) / 2) : cy + ch - pt.h)));
      if (orderT) {
        const pad = lot ? gap * .5 : 0;
        const ot = fitLine(M, orderT, txt, 800, lw - pad * 2, oH - pad * 2 - gap * .3, 0);
        if (ot) ops.push(c => {
          const by = cy + ch - oH + gap * .3, bh = oH - gap * .3;
          if (lot) { c.fillRect(cx, by, lw, bh); c.fillStyle = "#fff"; }
          drawLine(c, ot, cX(ot, cx + pad, lw - pad * 2), by + (bh - ot.h) / 2);
          c.fillStyle = "#000";
        });
      }
      const uw = cx + cw - mx;
      const ut = user ? fitWrapped(M, user, txt, wt("user"), uw, rowU - gap * .5, uLines, cap("user")) : null;
      if (ut) ops.push(c => drawWrapped(c, ut, mx, cy + Math.max(0, (rowU - ut.h) / 2), mid ? uw : 0));
      // date and time each get their own row ("12/7/26, 9:52 PM" splits at the comma; time-only or date-only formats use one row)
      const raw = on("date") ? String(d.date || "") : "";
      let dPart = "", tPart = "";
      if (raw.includes(", ")) { const i = raw.indexOf(", "); dPart = raw.slice(0, i); tPart = raw.slice(i + 2); }
      else if (/\d:\d/.test(raw)) tPart = raw; else dPart = raw;
      const cellW = mw - g2, cellH = rowD - gap * .5;
      const dCap = cap("date") || 0;
      // date and time share one size so they line up
      const both = [dPart, tPart].filter(Boolean).map(s => fitLine(M, s, txt, wt("date"), cellW * gv("date", .8, .3, 1), cellH * .5, dCap));
      const px = both.length ? Math.min(...both.map(t => t.px)) : 0;
      const at = s => s ? (() => { const r = M(s, txt, wt("date"), px); return { text: s, px, w: r.w, asc: r.asc, desc: r.desc, h: r.asc + r.desc, font: txt, weight: wt("date") }; })() : null;
      const dtt = at(dPart), tmt = at(tPart);
      const y1 = cy + rowU, y2 = y1 + rowD;
      if (dtt) ops.push(c => drawLine(c, dtt, cX(dtt, mx, cellW), y1 + (rowD - dtt.h) / 2));
      if (tmt) ops.push(c => drawLine(c, tmt, cX(tmt, mx, cellW), y2 + (rowD - tmt.h) / 2));
      // logo in the bottom-right corner: a plain "R" for now (look.grid.logo: false hides it; an uploaded image can replace it later)
      if (G.logo !== false) {
        const lt = fitLine(M, typeof G.logo === "string" && G.logo ? G.logo : "R", G.logoFont || "Georgia", 800, cx + cw - rx, rowD * .85, 0);
        if (lt) ops.push(c => drawLine(c, lt, rx + Math.max(0, (cx + cw - rx - lt.w) / 2), y2 + Math.max(0, (rowD - lt.h) / 2)));
      }
      // payment didn't clear (failed, or the sale was voided for it): a warning sign, a black triangle with a white "!", in the top-right slot
      if (d.unpaid || d.cancelled) {
        const sw = cx + cw - rx, side = Math.min(sw, rowD * .95 / .87), th = side * .87;
        const x0 = rx + (sw - side) / 2, y0 = y1 + (rowD - th) / 2;
        ops.push(c => {
          c.beginPath(); c.moveTo(x0 + side / 2, y0); c.lineTo(x0 + side, y0 + th); c.lineTo(x0, y0 + th); c.closePath(); c.fill();
          c.fillStyle = "#fff";
          const bw = side * .11, bx = x0 + side / 2 - bw / 2;
          c.fillRect(bx, y0 + th * .32, bw, th * .36);
          c.beginPath(); c.arc(x0 + side / 2, y0 + th * .80, bw * .62, 0, Math.PI * 2); c.fill();
          c.fillStyle = "#000";
        });
      }
    } else if (ticket) {
      // left: buyer # on top, price at the bottom · right: username on top, title and date at the bottom
      const lw = cw * .46;
      const nt = number ? fitLine(M, number, numFont, wt("number"), lw, ch * (price ? .64 : 1) - IN(.05), cap("number")) : null;
      const pt = price ? fitLine(M, price, txt, wt("price"), lw, ch * (number ? .28 : .5), cap("price")) : null;
      const left = Math.max(nt ? nt.w : 0, pt ? pt.w : 0);
      if (nt) ops.push(c => drawLine(c, nt, cx, cy, { underline: true }));
      if (pt) ops.push(c => drawLine(c, pt, cx, cy + ch - pt.h));
      const rx = cx + (left ? left + gap * 2 : 0), rw = cx + cw - rx;
      const end = bottom(rx, rw, cy, cy + ch);
      const ut = user ? fitWrapped(M, user, txt, wt("user"), rw, end - cy, uLines, cap("user")) : null;
      if (ut) ops.push(c => drawWrapped(c, ut, rx, cy + Math.max(0, (end - cy - ut.h) / 2)));
    } else if (stacked) {
      // top row: buyer # left, price right · then username, title, date
      const rowH = ch * .46;
      const pt = price ? fitLine(M, price, txt, wt("price"), cw * .42, rowH * .62, cap("price")) : null;
      const nt = number ? fitLine(M, number, numFont, wt("number"), cw - (pt ? pt.w + gap * 2 : 0), rowH, cap("number")) : null;
      const rowUsed = Math.max(nt ? nt.h : 0, pt ? pt.h : 0);
      if (nt) ops.push(c => drawLine(c, nt, cx, cy));
      if (pt) ops.push(c => drawLine(c, pt, cx + cw - pt.w, cy + (rowUsed - pt.h) / 2));
      const top = cy + rowUsed + gap;
      const end = bottom(cx, cw, top, cy + ch);
      const ut = user ? fitWrapped(M, user, txt, wt("user"), cw, end - top, uLines, cap("user")) : null;
      if (ut) ops.push(c => drawWrapped(c, ut, cx, top + Math.max(0, (end - top - ut.h) / 2)));
    } else {
      // side: buyer # on the left; username above price on the right · title and date along the bottom
      const end = bottom(cx, cw, cy, cy + ch);
      const rowH = end - cy;
      const nt = number ? fitLine(M, number, numFont, wt("number"), cw * .48, rowH, cap("number")) : null;
      if (nt) ops.push(c => drawLine(c, nt, cx, cy + (rowH - nt.h) / 2));
      const rx = cx + (nt ? nt.w + gap * 2 : 0), rw = cx + cw - rx;
      const pt = price ? fitLine(M, price, txt, wt("price"), rw, rowH * .36, cap("price")) : null;
      const uH = rowH - (pt ? pt.h + gap : 0);
      const ut = user ? fitWrapped(M, user, txt, wt("user"), rw, uH, uLines, cap("user")) : null;
      if (ut) ops.push(c => drawWrapped(c, ut, rx, cy + Math.max(0, (uH - ut.h) / 2)));
      if (pt) ops.push(c => drawLine(c, pt, rx, cy + rowH - pt.h));
    }
    return { W, H, ops };
  }

  async function toBase64(canvas) {
    if (canvas.convertToBlob) {
      const buf = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return btoa(s);
    }
    return canvas.toDataURL("image/png").split(",")[1];
  }

  async function render(look, data, opts) {
    look = look || {};
    const scratch = makeCanvas(8, 8).getContext("2d");
    const { W, H, ops } = layOut(scratch, look, data || {});
    const art = makeCanvas(Math.round(W), Math.round(H));
    const g = art.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, art.width, art.height);
    g.fillStyle = "#000";
    for (const op of ops) op(g);
    if (look.border) { const t = Math.max(2, PT(1.5)); g.lineWidth = t; g.strokeRect(t / 2, t / 2, art.width - t, art.height - t); }
    // pure black and white, so the thermal printer doesn't speckle
    const px = g.getImageData(0, 0, art.width, art.height), p = px.data;
    for (let i = 0; i < p.length; i += 4) { const v = p[i] * .3 + p[i + 1] * .59 + p[i + 2] * .11 < 170 ? 0 : 255; p[i] = p[i + 1] = p[i + 2] = v; p[i + 3] = 255; }
    g.putImageData(px, 0, 0);
    // turned chits: the printer gets a page the other way round
    const rot = look.rotate === "cw" || look.rotate === "ccw" ? look.rotate : "";
    let out = art;
    if (rot) {
      out = makeCanvas(art.height, art.width);
      const o = out.getContext("2d");
      if (rot === "cw") { o.translate(art.height, 0); o.rotate(Math.PI / 2); } else { o.translate(0, art.width); o.rotate(-Math.PI / 2); }
      o.drawImage(art, 0, 0);
    }
    const wIn = (rot ? +look.height || 1 : +look.width || 2), hIn = (rot ? +look.width || 2 : +look.height || 1);
    return { canvas: out, width: wIn, height: hIn, png: opts && opts.noPng ? null : await toBase64(out) };
  }

  root.RelChit = { render, DPI };
})(typeof self !== "undefined" ? self : this);
