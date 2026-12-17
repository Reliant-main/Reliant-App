// Shopify book fields: the cleanup rules, with no network or database in them so they can be tested alone.
// The owner's rules are in the project doc plans/shopify-book-fields-rules.md.
// Everything here only READS a listing. What may be written is limited in index.ts.

export type Listing = { id: string; title: string; descriptionHtml: string; tags: string[]; sku: string; barcodes: string[] };
export type Fields = { author?: string[]; genre?: string; subgenre?: string; format?: string; condition?: string; isbn?: string };
export type Outcome = { fields: Fields; lookup: string[]; review: string[]; fallbackAuthor?: string; kids?: boolean };

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);

// CashMonkey ends each description with lines such as "<br>Author/Artist:Kubler, Annie<br>". The last match is the real one.
export function line(html: string, label: string): string {
  let out = "";
  for (const part of html.split(/<br\s*\/?>/i)) {
    const t = decode(part.replace(/<[^>]+>/g, "")).trim();
    if (t.toLowerCase().startsWith(label.toLowerCase() + ":")) out = t.slice(label.length + 1).trim();
  }
  return out;
}

export function validIsbn(raw: string): string {
  const s = (raw || "").replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) return [...s].reduce((t, c, i) => t + (c === "X" ? 10 : +c) * (10 - i), 0) % 11 ? "" : s;
  if (/^97[89]\d{10}$/.test(s)) return [...s].reduce((t, c, i) => t + +c * (i % 2 ? 3 : 1), 0) % 10 ? "" : s;
  return "";
}
export function isbnOf(l: Listing): string {
  for (const b of l.barcodes) { const v = validIsbn(b); if (v) return v; }
  return validIsbn((l.sku.match(/^RDV\.([^.]+)\./) ?? [])[1] ?? "");
}

const FORMATS: Record<string, string> = {
  "hardcover": "Hardcover", "paperback": "Paperback", "mass market paperback": "Mass Market Paperback", "board book": "Board Book",
  "spiral bound": "Spiral-bound", "library binding": "Library Binding", "audio cd": "Audio CD", "dvd": "DVD", "calendar": "Calendar", "unknown binding": "",
};
const flat = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, " ").trim();
export const formatOf = (binding: string) => { const k = flat(binding); return !k ? "" : k in FORMATS ? FORMATS[k] : "Other"; };
const CONDITIONS = ["New", "Like New", "Very Good", "Good", "Acceptable"];
export const conditionOf = (c: string) => CONDITIONS.find((x) => flat(x) === flat(c)) ?? "";

// ---- Genre -------------------------------------------------------------------------------------------------------
export const GENRES = ["Fiction", "Children's Books", "Teen & Young Adult", "Comics & Graphic Novels", "Christian Books & Bibles", "Religion & Spirituality",
  "Biographies & Memoirs", "History", "Business & Money", "Politics & Current Events", "Self-Help", "Health & Wellness", "Parenting & Family", "Cookbooks & Food",
  "Science & Nature", "Education & Reference", "Art, Music & Photography", "Crafts, Hobbies & Home", "Sports & Outdoors", "Travel", "Humor & Entertainment", "Computers & Technology"];
const MAP: Record<string, string> = {
  "Politics & Culture": "Politics & Current Events", "Parenting & Relationships": "Parenting & Family", "Cookbooks": "Cookbooks & Food",
  "Education & Teaching": "Education & Reference", "Reference": "Education & Reference", "Foreign Language": "Education & Reference", "STEM": "Science & Nature",
  "Art & Photography": "Art, Music & Photography", "Crafts- Hobbies & Home": "Crafts, Hobbies & Home", "History- United States": "History",
};
const SUB: Record<string, string> = { "ThrillerSuspense": "Thriller & Suspense", "Sci Fi": "Science Fiction", "Inspirational": "Inspirational Fiction", "Historical": "Historical Fiction", "Adventure": "Action & Adventure" };
export function genreTag(tag: string): { genre: string; subgenre: string } | null {
  let m;
  if ((m = tag.match(/^Fiction - (.+)$/))) return { genre: "Fiction", subgenre: /^General\b/.test(m[1]) ? "" : SUB[m[1]] ?? m[1] };
  if ((m = tag.match(/^(Children's|Teen) - /))) {
    const age = tag.match(/Age (\d+-\d+)/);
    return { genre: m[1] === "Teen" ? "Teen & Young Adult" : "Children's Books", subgenre: age ? "Ages " + age[1] : "" };
  }
  if (tag === "Children's Books - General") return { genre: "Children's Books", subgenre: "" };
  if (tag === "History- United States") return { genre: "History", subgenre: "United States" };
  if (tag in MAP) return { genre: MAP[tag], subgenre: "" };
  return GENRES.includes(tag) ? { genre: tag, subgenre: "" } : null;
}
// Clear mistakes only. Anything changed here is also put on the review list.
function correct(g: string, title: string): string {
  const kids = g === "Children's Books" || g === "Teen & Young Adult";
  if (kids || g === "Fiction") return g;
  if (/:\s*a novel\b|\(a novel\)/i.test(title)) return g === "Christian Books & Bibles" ? g : "Fiction";
  if (g === "Health & Wellness" && /\b(cookbook|recipes?|desserts)\b/i.test(title)) return "Cookbooks & Food";
  if (g === "Humor & Entertainment" && /\b(guitar|piano|songbook|sheet music|recorder method|ukulele)\b/i.test(title)) return "Art, Music & Photography";
  if (g !== "Christian Books & Bibles" && g !== "Religion & Spirituality" && /\b(devotional|bible study)\b/i.test(title)) return "Christian Books & Bibles";
  return g;
}
// For books CashMonkey sent with no category, where the title itself says what it is.
const KIDS_SERIES = /\b(amelia bedelia|skippyjon jones|robin hill school|berenstain bears|curious george|clifford the|magic tree house|junie b\.? jones|captain underpants|diary of a wimpy kid|dr\.? seuss|little critter|step into reading|i can read|magic school bus|pete the cat|fancy nancy|thomas the tank|paw patrol|peppa pig)\b/i;
// A description that says the book is for children. Used only to question an outside "Fiction" or "Humor", because
// parenting and teaching books talk about ages and grades too.
const KIDS_TEXT = /\b(caldecott|picture book|early reader|beginning readers?|pre-?k)\b|\bages?:?\s*[2-9]\s*(?:-|–|to)\s*(?:[3-9]|1[0-2])\b/i;
function fromTitle(title: string): { genre: string; subgenre: string } | null {
  if (KIDS_SERIES.test(title)) return { genre: "Children's Books", subgenre: "" };
  if (/\b(harlequin|silhouette|love inspired)\b/i.test(title)) return { genre: "Fiction", subgenre: "Romance" };
  if (/\b(cookbook|recipes)\b/i.test(title)) return { genre: "Cookbooks & Food", subgenre: "" };
  if (/\broad atlas(es)?\b|\btravel guide\b/i.test(title)) return { genre: "Travel", subgenre: "" };
  return null;
}
// Categories from Google Books / Open Library, for books CashMonkey sent with no category. First rule that fits wins.
const OUTSIDE: [RegExp, string][] = [
  [/juvenile|children'?s|picture books/i, "Children's Books"], [/young adult/i, "Teen & Young Adult"], [/comics|graphic novels/i, "Comics & Graphic Novels"],
  [/christian|bible|jesus|church|theolog/i, "Christian Books & Bibles"], [/religio|spiritual|islam|buddh|juda/i, "Religion & Spirituality"],
  [/cook(ing|ery|book)|recipes/i, "Cookbooks & Food"], [/biograph|autobiograph|memoir/i, "Biographies & Memoirs"], [/self-help/i, "Self-Help"],
  [/fiction/i, "Fiction"], [/business|economics|finance|marketing|management|investment|investing|retirement|accounting/i, "Business & Money"], [/computers?|technology/i, "Computers & Technology"],
  [/health|medical|medicine|fitness|hygiene|diet|nutrition|disease/i, "Health & Wellness"], [/family|parenting/i, "Parenting & Family"], [/politic/i, "Politics & Current Events"],
  [/sports|recreation/i, "Sports & Outdoors"], [/travel/i, "Travel"], [/music|photograph|^art\b|architecture/i, "Art, Music & Photography"],
  [/crafts|hobbies|gardening|house|pets/i, "Crafts, Hobbies & Home"], [/science|nature|mathematics/i, "Science & Nature"], [/histor/i, "History"],
  [/education|study aids|foreign language|language arts|reference|dictionar/i, "Education & Reference"], [/humor|performing arts|games/i, "Humor & Entertainment"],
];
const FOR_KIDS = /juvenile (fiction|non-?fiction|literature|poetry|works|drama)|children'?s (fiction|non-?fiction|books?|stories|literature|poetry)|picture books/i;
export function genreFromOutside(categories: string[]): string {
  // Book sites list a children's book under "Fiction" or "Humor" as well, often first. The children's entry wins wherever it is.
  for (const c of categories) { if (FOR_KIDS.test(c)) return "Children's Books"; if (/young adult/i.test(c)) return "Teen & Young Adult"; }
  for (const c of categories) {           // "nonfiction" must never read as fiction
    const t = c.replace(/non-?fiction/gi, "");
    for (const [re, g] of OUTSIDE) if (re.test(t)) return g;
  }
  return "";
}

// ---- Author ------------------------------------------------------------------------------------------------------
const COMPANY = /\b(publish(ing|ers?|ications?)|press|compan(y|ies)|editors? of|staff|inc|llc|ltd|books|magazine|association|society|institute|university|museum|studios?|disney|national geographic|dk|travel guides|guideposts|rand mcnally|scholastic|kaplan|fodor'?s|hinkler|steck-vaughn|houghton mifflin|parragon|igloobooks|hallmark|teaching resources|jcpenney|nascar|editorial|e-z play)\b/i;
const SURE_COMPANY = /\b(publish(ing|ers?)|publications?|staff|inc|llc|ltd|compan(y|ies)|editors? of|association|society|museum)\b/i;   // even when written "Name, Ltd."
const VARIOUS = /^(various|various authors?|unknown|anonymous|(unknown|anonymous|no) (author|artist)s?|(author )?not (available|applicable|listed|indicated|stated|specified|given)|no author( listed)?|n\/?a|none|multiple|author)$/i;
const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s,;.]+|[\s,;]+$/g, "").trim();
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s.'’-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
// "National Geographic Learning National Geographic Learning", with or without a comma between. Needs two words a side, so "Duran Duran" stays.
const once = (s: string) => { const w = s.replace(/,/g, " ").split(/\s+/).filter(Boolean), h = w.length / 2; return h >= 2 && h % 1 === 0 && w.slice(0, h).join(" ").toLowerCase() === w.slice(h).join(" ").toLowerCase() ? w.slice(0, h).join(" ") : s; };
// Degrees after a name, and written-out ones before it ("M.S., M.A. Mary Ellen Copeland"; "J.D. Robb" is left alone).
function strip(s: string): string {
  for (let was = ""; was !== s;) { was = s; s = s.replace(/[\s,]+(P[Hh]\.?\s?D\.?|M\.?D\.?|E[Dd]\.?D\.?|M\.?Ed\.?|D\.?D\.?S\.?|Psy\.?D\.?|MSN|BSN|B\.?\s?Ed\.?|B\.?S\.?|BA|B\.A\.?|M\.?S\.?|MA|M\.A\.?|MBA|CN|APRN|GNP|GCNS|BC-GNP|BC|FNP|RN|RD|MSW|LCSW|LMFT|LPC|DVM|MPH|RA|AIA|CPA|CFP|JD|Esq\.?|Mr\.?|Mrs\.?|Ms\.?)\s*$/, ""); }
  return s.replace(/^((M\.S|M\.A|M\.D|J\.D|Ph\.D|Ed\.D|M\.Ed)\.?,?\s+)+(?=\p{Lu}\p{Ll}+\s+\S)(?!(Van|Von|De|Del|La|Le|Mac|Mc)\s)/u, "");
}
const ONE_NAME = /^(avi|radclyffe|colette|voltaire|plato|homer|aesop|sapphire|zane|sophocles|ovid|virgil|aristotle|euripides|stendhal|saki|hergé|confucius|rumi|molière|moliere|mencius|epictetus|plutarch|herodotus)$/i;
function clean(n: string): string {
  if (/^\s*(dr\.?\s+)?seuss(\s*,?\s*dr\.?)?\s*$/i.test(n)) return "Dr. Seuss";
  let s = n.replace(/\([^)]*\)/g, " ").replace(/^(compiled|edited|illustrated|written) by\s+/i, "").replace(/^by\s+/i, "");
  s = s.replace(/(^|\s)(Dr|Prof)\.?\s+(?=\p{Lu})/gu, "$1").replace(/(^|\s)Dr\.?$/, "");
  s = strip(s).replace(/^(with|foreword by|introduction by)\s+/i, "").replace(/\s+\.(?=\s|$)/g, "");
  s = once(tidy(s)).replace(/^(\S+ .*?)(\S+)\s+\2$/i, "$1$2").replace(/^(Ms|Mrs|Mr|Miss)\.?\s+(?=\S+\s+\S)/, "");
  if (/^[a-z]+(-[a-z]+)+$/.test(s)) s = s.replace(/-/g, " ");
  const letters = s.replace(/[^\p{L}]/gu, "");
  if (letters === letters.toLowerCase() || (letters.length > 4 && letters === letters.toUpperCase())) s = titleCase(s);
  return s;
}
// "International, LTD. Publication" and "Publishers, Thomas Nelson" are company names turned round by CashMonkey.
function companyName(chunk: string): string {
  const b = chunk.split(",").map(tidy).filter(Boolean); if (b.length !== 2) return clean(chunk);
  const end = b[1].match(/^(ltd|inc|llc)\b\.?\s*(.*)$/i);
  let n = chunk;
  if (end) n = `${end[2] ? end[2] + " " : ""}${b[0]}, ${end[1].toLowerCase() === "llc" ? "LLC" : end[1][0].toUpperCase() + end[1].slice(1).toLowerCase() + "."}`;
  else if (!b[0].includes(" ") && SURE_COMPANY.test(b[0])) n = `${b[1]} ${b[0]}`;
  return clean(n).replace(/^Publications? International\b/i, "Publications International");
}
const words = (s: string) => tidy(s).split(" ").filter(Boolean).length;
// "Last, First" turned round. "Last, First, Jr." keeps its ending last.
const DEGREES = /^((Ph\.?\s?D|M\.?\s?D|Ed\.?D|D\.?D\.?S|Psy\.?D|Th\.?D|D\.?O|D\.?Min|M\.?S\.?W|M\.?S|M\.?A|B\.?S|B\.?A|B\.?Ed|BSN|M\.?B\.?A|M\.?Ed|M\.?Div|M\.?P\.?H|R\.?N|R\.?D|MSN|APRN|GNP|BC|FNP|LCSW|LPC|LMFT|DVM|C\.?P\.?A|J\.?D|Esq|CFP|FACS|Dr|Mr|Mrs|Ms|Prof|Rev)\.?[\s.]*)+$/;
const TWO_NAMES = /^\p{Lu}[\p{L}'’-]+(\s\p{Lu}\.){1,2}\s\p{Lu}[\p{L}'’-]+$/u;   // "Kenneth N. Taylor" is a whole person, never a last name
function turn(p: string): { name: string; unsure: boolean } {
  let bits = p.split(",").map(tidy).filter(Boolean);
  if (bits.length > 1) bits = bits.filter((b, i) => !i || !DEGREES.test(b));       // "Grant Cooper, M.D."
  if (bits.length === 1) return { name: bits[0], unsure: false };
  const jr = bits.length > 2 && /^(jr|sr|ii|iii|iv)\.?$/i.test(bits[bits.length - 1]) ? bits.pop()! : "";
  if (bits.length > 2) return { name: bits.join(", "), unsure: true };
  // credentials sit on the last name in CashMonkey's text: "Webster Boneham Ph.D., Sheila"
  const last = clean(bits[0]);
  return { name: tidy(`${strip(" " + bits[1]).trim()} ${last} ${jr}`), unsure: false };
}
export function authorsOf(raw: string): { names: string[]; company: string; problems: string[] } {
  const names: string[] = [], problems: string[] = []; let company = "";
  for (const chunk of raw.split(/[|;]/).map(tidy).filter(Boolean).map(once)) {
    if ((/^[^,&]+,[^,&]+$/.test(chunk) ? SURE_COMPANY : COMPANY).test(chunk)) { company ||= companyName(chunk); continue; }
    let people = [chunk];
    if (/\s(&|and)\s/i.test(chunk)) {
      const sides = chunk.split(/\s(?:&|and)\s/i);
      const list = sides.flatMap((s) => s.split(","));
      people = list.every((x) => words(x) >= 2) ? list                    // "Ata Karim, Robert Shoop & Michael Finnegan"
        : sides.every((s) => s.includes(",") || words(s) >= 2) ? sides : [chunk];
    }
    // "Sarah Butler, Budd Coates, Dennis Skinner" and "Kenneth N. Taylor, George Wilson" are lists of whole names.
    people = people.flatMap((p) => { const all = p.split(",").map(tidy).filter(Boolean), b = all.filter((x) => !DEGREES.test(x)); return b.length > 1 && b.every((x) => words(x) >= 2 && words(x) <= 4) && (b.length > 2 || all.length - b.length > 1 || b.some((x) => TWO_NAMES.test(x))) ? b : [p]; });
    for (const p of people) {
      const t = turn(p); const n = clean(t.name);
      if (!n || VARIOUS.test(n)) continue;
      if ((p.includes(",") ? SURE_COMPANY : COMPANY).test(n)) { company ||= n; continue; }
      if (t.unsure) { problems.push(`Author text is unclear: ${p}`); continue; }
      if (words(n) < 2 && !ONE_NAME.test(n)) { problems.push(`Only one name given: ${n}`); continue; }
      if (!names.includes(n)) names.push(n);
    }
  }
  // With other authors found, a leftover single word is not worth asking the owner about.
  return { names, company, problems: names.length ? problems.filter((p) => !p.startsWith("Only one name")) : problems };
}

// ---- Media -------------------------------------------------------------------------------------------------------
// Movies, music, tapes and games are a side line with their own part of the website (owner, 2026-12-17), so they get no author,
// genre or place on the list. CashMonkey tags every book and audiobook "book". A printed binding or sheet music also means it isn't media.
const MEDIA = new Set(["music", "video", "dvd", "dvd-rom", "video-cd", "vhs-tape", "audio-cd", "audio-cassette", "blu-ray", "cd-rom", "software", "video-game", "video games", "game_video"]);
const PRINTED = new Set(["book", "hardcover", "paperback", "mass market paperback", "board book", "spiral bound", "library binding", "sheet music"]);
export const isMedia = (tags: string[]) => tags.some((t) => MEDIA.has(t.toLowerCase())) && !tags.some((t) => PRINTED.has(flat(t)));

// ---- One listing -------------------------------------------------------------------------------------------------
export function plan(l: Listing): Outcome {
  const f: Fields = {}, lookup: string[] = [], review: string[] = [];
  const d = l.descriptionHtml || "";
  if (isMedia(l.tags)) {
    const fmt = formatOf(line(d, "Binding")), con = conditionOf(line(d, "Condition") || (l.tags.find((t) => conditionOf(t)) ?? ""));
    return { fields: { ...(fmt && { format: fmt }), ...(con && { condition: con }) }, lookup, review };
  }
  let raw = line(d, "Author/Artist");
  if (!raw) raw = (decode(d).match(/(?:^|>)\s*Book by ([^<]{3,80}?)\s*(?:<|$)/) ?? [])[1] ?? "";
  const a = authorsOf(raw);
  if (a.names.length) f.author = a.names; else lookup.push("author");
  review.push(...a.problems);

  const hit = l.tags.map((t) => ({ t, g: genreTag(t) })).find((x) => x.g);
  if (hit?.g) {
    const g = correct(hit.g.genre, decode(l.title));
    f.genre = g;
    if (g !== hit.g.genre) review.push(`Genre changed from CashMonkey's "${hit.t}" to "${g}"`);
    else if (hit.g.subgenre) f.subgenre = hit.g.subgenre;
    if (g === "Fiction" && /\bthriller\b/i.test(decode(l.title)) && !/Thriller|Mystery/.test(f.subgenre ?? "")) {
      f.subgenre = "Thriller & Suspense"; review.push(`Subgenre changed from CashMonkey's "${hit.t}" to "Thriller & Suspense"`);
    }
  } else {
    const t = fromTitle(decode(l.title));
    if (t) { f.genre = t.genre; if (t.subgenre) f.subgenre = t.subgenre; review.push(`Genre "${t.genre}" came from the title`); } else lookup.push("genre");
  }

  const fmt = formatOf(line(d, "Binding")); if (fmt) f.format = fmt;
  const con = conditionOf(line(d, "Condition") || (l.tags.find((t) => conditionOf(t)) ?? "")); if (con) f.condition = con;
  const isbn = isbnOf(l); if (isbn) f.isbn = isbn;
  return { fields: f, lookup, review, fallbackAuthor: a.company || undefined, kids: KIDS_TEXT.test(decode(d)) };
}

// Adds what the outside lookup found. A person beats a company; a company beats nothing; nothing goes to review.
export function finish(o: Outcome, found: { authors: string[]; categories: string[] } | null): Outcome {
  const f = { ...o.fields }, review = [...o.review];
  if (o.lookup.includes("author")) {
    const people = authorsOf((found?.authors ?? []).map((x) => x.replace(/,/g, "")).join("|")).names;
    if (people.length) f.author = people;
    else if (o.fallbackAuthor) f.author = [o.fallbackAuthor];
    else review.push("NEEDS AUTHOR");
  }
  if (o.lookup.includes("genre")) {
    let g = genreFromOutside(found?.categories ?? []);
    if (o.kids && (g === "Fiction" || g === "Humor & Entertainment")) g = "Children's Books";
    if (g) { f.genre = g; review.push(`Genre "${g}" came from an outside book site`); } else review.push("NEEDS GENRE");
  }
  return { ...o, fields: f, review, lookup: [] };
}
