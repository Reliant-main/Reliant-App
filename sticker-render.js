/* Reliant copy stickers: draws one used-book copy sticker (Code 128 barcode of the copy code, with the
   title, copy code and ISBN as text) for the Zebra label printer.
   Used by the App's Copy stickers page and by the Reliant Scan Helper extension (a copy of this file lives
   in scan-helper/). Works with a normal <canvas> and with OffscreenCanvas (extension background).

   RelSticker.SIZES                       label sizes to pick from (inches)
   RelSticker.draw(canvas, s, size)       s = { sticker, isbn, title }  size = { w, h } in inches
   RelSticker.png(s, size) -> Promise<base64 PNG>   (for the background printer helper)
*/
(function (root) {
  "use strict";
  const DPI = 203;   // Zebra ZP450
  const SIZES = [
    { id: "2.25x1.25", w: 2.25, h: 1.25, label: '2.25 × 1.25 in' },
    { id: "2x1", w: 2, h: 1, label: '2 × 1 in' },
    { id: "3x1", w: 3, h: 1, label: '3 × 1 in' },
    { id: "2.25x0.75", w: 2.25, h: 0.75, label: '2.25 × 0.75 in' },
    { id: "4x2", w: 4, h: 2, label: '4 × 2 in' }
  ];
  // Code 128 bar/space widths for values 0–106 (106 = stop, 7 elements)
  const P = ("212222,222122,222221,121223,121322,131222,122213,122312,132212,221213,221312,231212,112232,122132,122231,113222," +
    "123122,123221,223211,221132,221231,213212,223112,312131,311222,321122,321221,312212,322112,322211,212123,212321,232121," +
    "111323,131123,131321,112313,132113,132311,211313,231113,231311,112133,112331,132131,113123,113321,133121,313121,211331," +
    "231131,213113,213311,213131,311123,311321,331121,312113,312311,332111,314111,221411,431111,111224,111422,121124,121421," +
    "141122,141221,112214,112412,122114,122411,142112,142211,241211,221114,413111,241112,134111,111242,121142,121241,114212," +
    "124112,124211,411212,421112,421211,212141,214121,412121,111143,111341,131141,114113,114311,411113,411311,113141,114131," +
    "311141,411131,211412,211214,211232,2331112").split(",");

  // modules (1 = bar) for a text in code set B
  function code128(text) {
    const vals = [104];
    for (const ch of String(text)) { const v = ch.charCodeAt(0) - 32; vals.push(v >= 0 && v < 95 ? v : 0); }
    let sum = 104; for (let i = 1; i < vals.length; i++) sum += vals[i] * i;
    vals.push(sum % 103, 106);
    const out = [];
    for (const v of vals) { [...P[v]].forEach((w, i) => { for (let k = 0; k < +w; k++) out.push(i % 2 === 0 ? 1 : 0); }); }
    return out;
  }

  function fit(ctx, text, maxW, px, weight) {
    let size = px;
    ctx.font = `${weight} ${size}px Arial, Helvetica, sans-serif`;
    while (size > 8 && ctx.measureText(text).width > maxW) { size -= 1; ctx.font = `${weight} ${size}px Arial, Helvetica, sans-serif`; }
    if (ctx.measureText(text).width <= maxW) return text;
    let t = text;
    while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
    return t.trimEnd() + "…";
  }

  function draw(canvas, s, size) {
    const W = Math.round(size.w * DPI), H = Math.round(size.h * DPI);
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#000"; ctx.textBaseline = "alphabetic";
    const pad = Math.round(0.06 * DPI), inner = W - pad * 2;
    const code = String(s.sticker || "").toUpperCase();
    const isbn = String(s.isbn || "");
    const title = String(s.title || "").trim();

    // rows: title · barcode · code + ISBN
    const titlePx = Math.round(Math.min(H * 0.15, 0.16 * DPI));
    const codePx = Math.round(Math.min(H * 0.2, 0.22 * DPI));
    let y = pad;
    if (title) {
      const t = fit(ctx, title, inner, titlePx, "bold");
      ctx.textAlign = "center"; ctx.fillText(t, W / 2, y + titlePx * 0.85);
      y += titlePx + Math.round(0.03 * DPI);
    }
    const bottom = H - pad - codePx - Math.round(0.03 * DPI);
    const mods = code128(code), quiet = 20;
    const mw = Math.max(1, Math.min(3, Math.floor(inner / (mods.length + quiet))));
    const bw = mods.length * mw, x0 = Math.round((W - bw) / 2);
    const bh = Math.max(Math.round(0.25 * DPI), bottom - y);
    for (let i = 0; i < mods.length; i++) if (mods[i]) ctx.fillRect(x0 + i * mw, y, mw, bh);

    const by = H - pad - Math.round(codePx * 0.12);
    ctx.textAlign = "left";
    ctx.font = `bold ${codePx}px Arial, Helvetica, sans-serif`;
    ctx.fillText(code, pad, by);
    const cw = ctx.measureText(code).width;
    if (isbn) {
      ctx.textAlign = "right";
      const t = fit(ctx, isbn, Math.max(20, inner - cw - Math.round(0.08 * DPI)), Math.round(codePx * 0.62), "normal");
      ctx.fillText(t, W - pad, by);
    }
    return { w: W, h: H };
  }

  async function png(s, size) {
    let blob;
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(10, 10); draw(c, s, size);
      blob = await c.convertToBlob({ type: "image/png" });
    } else {
      const c = document.createElement("canvas"); draw(c, s, size);
      blob = await new Promise(r => c.toBlob(r, "image/png"));
    }
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  const sizeOf = id => SIZES.find(z => z.id === id) || SIZES[0];
  root.RelSticker = { DPI, SIZES, sizeOf, code128, draw, png };
})(typeof self !== "undefined" ? self : window);
