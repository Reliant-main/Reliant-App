// Run: node --experimental-strip-types --test supabase/functions/shopify-fields/rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorsOf, plan, finish, genreTag, genreFromOutside, validIsbn, formatOf, line } from "./rules.ts";
const L = (o: object) => ({ id: "1", title: "T", descriptionHtml: "", tags: [], sku: "", barcodes: [], ...o });
test("authors", () => {
  const is = (raw: string, ...want: string[]) => assert.deepEqual(authorsOf(raw).names, want, raw);
  is("Kubler, Annie", "Annie Kubler"); is("Liz Curtis Higgs", "Liz Curtis Higgs"); is("Robb, J. D.", "J. D. Robb");
  is("Webster Boneham Ph.D., Sheila", "Sheila Webster Boneham"); is("Calbom  MS  CN, Cherie", "Cherie Calbom");
  is("Hyman, Dr. Mark", "Mark Hyman"); is("Dr. Bill Hamon", "Bill Hamon"); is("beverly-sommers", "Beverly Sommers");
  is("Lewis, Robert|Wilkins, Rob|Bob Buford", "Robert Lewis", "Rob Wilkins", "Bob Buford");
  is("Ata Karim, Robert Shoop & Michael Finnegan", "Ata Karim", "Robert Shoop", "Michael Finnegan");
  is("King, Martin Luther, Jr.", "Martin Luther King Jr."); is("Gladys Rosa-Mendoza|Jackie Snider", "Gladys Rosa-Mendoza", "Jackie Snider");
  is("O'Neil, Annie", "Annie O'Neil"); is("George H. W. Bush", "George H. W. Bush"); is("Caroline Pedler (illustrator)", "Caroline Pedler");
  is("McLaren, Brian D.", "Brian D. McLaren"); is("Más, Alicia", "Alicia Más"); is("JB", );
  is("Various"); is("Cullinan"); is("DK Publishing"); is("Editors of Studio Fun International"); is("Book Company");
  is("Press, Julian", "Julian Press");
  assert.equal(authorsOf("Compiled by Barbour Staff").company, "Barbour Staff");
  assert.equal(authorsOf("Various").company, "");
});
test("genre and subgenre", () => {
  assert.deepEqual(genreTag("Fiction - ThrillerSuspense"), { genre: "Fiction", subgenre: "Thriller & Suspense" });
  assert.deepEqual(genreTag("Fiction - General K-O"), { genre: "Fiction", subgenre: "" });
  assert.deepEqual(genreTag("Children's - Grade 3-5- Age 8-11"), { genre: "Children's Books", subgenre: "Ages 8-11" });
  assert.deepEqual(genreTag("Teen - Grade 10-12- Age 15-18"), { genre: "Teen & Young Adult", subgenre: "Ages 15-18" });
  assert.equal(genreTag("Annie Kubler"), null);
  assert.equal(genreFromOutside(["Juvenile Nonfiction / Animals"]), "Children's Books"); assert.equal(genreFromOutside(["Nonfiction"]), "");
});
test("isbn, format, lines", () => {
  assert.equal(validIsbn("031028418X"), "031028418X"); assert.equal(validIsbn("B0013P1E92"), ""); assert.equal(validIsbn("0310284181"), "");
  assert.equal(formatOf("mass-market-paperback"), "Mass Market Paperback"); assert.equal(formatOf("Unknown-Binding"), ""); assert.equal(formatOf("VHS Tape"), "Other");
  assert.equal(line("Condition: odd<br>Condition: Good<br><b>Condition Notes</b>: x", "Condition"), "Good");
});
test("whole listing: _ns sku still gets its ISBN from the barcode", () => {
  const o = plan(L({ title: "Sleep", tags: ["book", "Good"], sku: "56JPY7000NLK_ns", barcodes: ["0525454624"], descriptionHtml: "Text<br>Condition: Acceptable<br>Author/Artist:DK Publishing<br>Binding: Board book<br>" }));
  assert.equal(o.fields.isbn, "0525454624"); assert.deepEqual(o.lookup, ["author", "genre"]);
  const p = finish(o, { authors: ["Camilla Gersh"], categories: ["Juvenile Nonfiction"] });
  assert.deepEqual(p.fields.author, ["Camilla Gersh"]); assert.equal(p.fields.genre, "Children's Books");
  const q = finish(o, null); assert.deepEqual(q.fields.author, ["DK Publishing"]); assert.ok(q.review.includes("NEEDS GENRE")); assert.equal(q.fields.genre, undefined);
});

test("fixes from the first preview (2026-12-15)", () => {
  assert.deepEqual(authorsOf("Weitzman DVM  MPH, Gary").names, ["Gary Weitzman"]); assert.deepEqual(authorsOf("Germer RA Mr., Jerry").names, ["Jerry Germer"]);
  assert.equal(authorsOf("Fodor's Travel Guides").company, "Fodor's Travel Guides"); assert.equal(authorsOf("Guideposts").company, "Guideposts");
  const g = (title: string, ...tags: string[]) => { const f = plan(L({ title, tags })).fields; return [f.genre, f.subgenre]; };
  assert.deepEqual(g("The Amish Bachelor's Choice (Love Inspired)", "book"), ["Fiction", "Romance"]);
  assert.deepEqual(g("24 Hours: A Suspense Thriller", "Fiction - Romance"), ["Fiction", "Thriller & Suspense"]);
  assert.deepEqual(g("Rand McNally Road Atlases, 2019", "book"), ["Travel", undefined]);
  assert.equal(genreFromOutside(["Marketing, management"]), "Business & Money"); assert.equal(genreFromOutside(["Retirement, planning"]), "Business & Money"); assert.equal(genreFromOutside(["Care and hygiene"]), "Health & Wellness");
});
test("a cookbook with no category is placed from its title", () => {
  assert.equal(plan(L({ title: "Turn Up the Flavor 200 Delicious Recipes That Pack a Punch Weightwatchers 360 Cookbook", tags: ["book"] })).fields.genre, "Cookbooks & Food");
});
test("fixes from the 500 (2026-12-16)", () => {
  for (const x of ["unknown author", "Unknown Author", "Anonymous Author"]) { const a = authorsOf(x); assert.deepEqual([a.names, a.company, a.problems], [[], "", []], x); }
  const c = (raw: string) => authorsOf(raw).company;
  assert.equal(c("International, LTD. Publication"), "Publications International, Ltd."); assert.equal(c("Publishers, Thomas Nelson"), "Thomas Nelson Publishers");
  assert.equal(c("Barbour Publishing, Inc."), "Barbour Publishing, Inc."); assert.equal(c("Compiled by Barbour Staff"), "Barbour Staff");
  assert.deepEqual(authorsOf("Press, Julian").names, ["Julian Press"]);
  assert.equal(finish(plan(L({ descriptionHtml: "<br>Author/Artist:unknown author<br>" })), null).fields.author, undefined);
  assert.equal(genreFromOutside(["Fiction", "Dogs, fiction", "Juvenile fiction"]), "Children's Books"); assert.equal(genreFromOutside(["Humorous stories", "Children's stories"]), "Children's Books");
  assert.equal(genreFromOutside(["Fiction", "Young adult fiction"]), "Teen & Young Adult"); assert.equal(genreFromOutside(["Fiction", "Romance"]), "Fiction");
  const g = (title: string, d: string, cat: string[]) => finish(plan(L({ title, descriptionHtml: d, tags: ["book"] })), { authors: [], categories: cat }).fields.genre;
  assert.equal(g("Skippyjon Jones in the Doghouse", "", ["Fiction"]), "Children's Books"); assert.equal(g("Amelia Bedelia Helps Out", "", ["Humor"]), "Children's Books");
  assert.equal(g("Robin Hill School: The Pumpkin Patch", "Grades: Pre-K - 2", ["Fiction"]), "Children's Books"); assert.equal(g("The Rain Came Down", "Caldecott Honor artist David Shannon", ["Fiction"]), "Children's Books");
  assert.equal(g("Calm Parenting", "for ages 3 to 7", ["Parenting"]), "Parenting & Family"); assert.equal(g("Island of the Dawn", "", ["Fiction"]), "Fiction");
});
test("name fixes (2026-12-16)", () => {
  const n = (raw: string) => authorsOf(raw).names;
  for (const x of ["Seuss", "Dr. Seuss", "Seuss, Dr.", "Seuss, Dr", "dr. seuss", "DR. SEUSS"]) assert.deepEqual(n(x), ["Dr. Seuss"], x);
  assert.deepEqual(n("Dr. Seuss|Stan Berenstain"), ["Dr. Seuss", "Stan Berenstain"]);
  for (const x of ["Howard, Ms. Kate", "Ms. Kate Howard", "Howard Ms., Kate"]) assert.deepEqual(n(x), ["Kate Howard"], x);
  assert.deepEqual(n("Audrey Seuss-Geisel"), ["Audrey Seuss-Geisel"]); assert.deepEqual(n("Missy Robertson"), ["Missy Robertson"]); assert.deepEqual(n("Hyman, Dr. Mark"), ["Mark Hyman"]);
  assert.equal(authorsOf("National Geographic Learning, National Geographic Learning").company, "National Geographic Learning");
  assert.equal(finish(plan(L({ descriptionHtml: "<br>Author/Artist:National Geographic Learning, National Geographic Learning<br>", barcodes: [] })), { authors: ["National Geographic Learning National Geographic Learning"], categories: [] }).fields.author?.[0], "National Geographic Learning");
});
test("slips seen during the fill (2026-12-16)", () => {
  const n = (raw: string) => authorsOf(raw).names;
  assert.deepEqual(n("Grant Cooper, M.D.|Alex Visco, MD"), ["Grant Cooper", "Alex Visco"]); assert.deepEqual(n("Cooper, Grant, M.D."), ["Grant Cooper"]); assert.deepEqual(n("Ma, Yo-Yo"), ["Yo-Yo Ma"]);
  assert.deepEqual(n("Author Not Indicated"), []); assert.deepEqual(n("Lubin, Bruce Lubin"), ["Bruce Lubin"]);
  assert.deepEqual(n("Leslie Bonci, Sarah Butler, Budd Coates"), ["Leslie Bonci", "Sarah Butler", "Budd Coates"]);
  assert.deepEqual(n("George M. Wilson, Kenneth N. Taylor"), ["George M. Wilson", "Kenneth N. Taylor"]); assert.deepEqual(n("Garcia Marquez, Gabriel"), ["Gabriel Garcia Marquez"]);
  assert.deepEqual(n("King, Martin Luther, Jr."), ["Martin Luther King Jr."]); assert.deepEqual(n("George H. W. Bush"), ["George H. W. Bush"]);
});
test("author lines from 800 listings (2026-12-16)", () => {
  const n = (raw: string) => authorsOf(raw).names;
  assert.deepEqual(n("M.S., M.A. Mary Ellen Copeland"), ["Mary Ellen Copeland"]); assert.deepEqual(n("J.D. William A. Stanmeyer"), ["William A. Stanmeyer"]); assert.deepEqual(n("J.D. Robb"), ["J.D. Robb"]); assert.deepEqual(n("M.D. Grant Cooper"), ["Grant Cooper"]);
  assert.deepEqual(n("Bock, Darrell L. PH.D."), ["Darrell L. Bock"]); assert.deepEqual(n("Meiner EdD  APRN  BC-GNP, Sue E.|Lueckenotte MS  BC  GNP  GCNS, Annette"), ["Sue E. Meiner", "Annette Lueckenotte"]);
  assert.deepEqual(n("Harwood, Ronald (Editor)."), ["Ronald Harwood"]); assert.deepEqual(n("Ken Ham|with Cindy Malott"), ["Ken Ham", "Cindy Malott"]);
  assert.deepEqual(n("Susan Adcock, MS, RN, Christi Blair, MSN, RN"), ["Susan Adcock", "Christi Blair"]); assert.deepEqual(n("Avi"), ["Avi"]);
  assert.equal(authorsOf("Scholastic").company, "Scholastic"); assert.deepEqual(authorsOf("Scholastic").problems, []); assert.deepEqual(authorsOf("Andrew Clements|Yoshi").problems, []); assert.equal(authorsOf("Erickson").problems.length, 1);
  assert.deepEqual(n("Homer Hickam"), ["Homer Hickam"]); assert.deepEqual(n("Emma Brooks"), ["Emma Brooks"]);
});
test("bachelor's degrees (2026-12-17)", () => {
  const n = (raw: string) => authorsOf(raw).names;
  assert.deepEqual(n("LaFleur Brooks RN  BEd, Myrna|LaFleur Brooks MEd  MA, Danielle"), ["Myrna LaFleur Brooks", "Danielle LaFleur Brooks"]);
  assert.deepEqual(n("Jenson M.D., Christopher|Sorcher M.S., Jessica|Sorcher B.A., Rachael"), ["Christopher Jenson", "Jessica Sorcher", "Rachael Sorcher"]);
  assert.deepEqual(n("Jane Doe, B.S."), ["Jane Doe"]); assert.deepEqual(n("Ba, Mariama"), ["Mariama Ba"]); assert.deepEqual(n("B.S. Johnson"), ["B.S. Johnson"]); assert.deepEqual(n("B.A. Paris"), ["B.A. Paris"]);
});
import { isMedia } from "./rules.ts";
test("media is not a book (2026-12-17)", () => {
  for (const t of [["DVD", "Good"], ["Audio-CD", "Good", "music"], ["Good", "VHS-Tape", "video"], ["Good", "software", "Video-Game"], ["CD-ROM", "Good", "video games"], ["dvd", "Good", "Unknown-Binding"]]) assert.ok(isMedia(t), t.join());
  for (const t of [["audio-cd", "book", "Fiction - Mystery"], ["book", "DVD", "Good"], ["Good", "tv series video on demand"], ["Art & Photography", "musical instruments", "Sheet-music", "video"], ["Acceptable", "dvd", "Paperback"], ["digital music track", "Good", "Paperback"], ["Good", "Hardcover", "home"], []]) assert.ok(!isMedia(t), t.join());
  const o = plan(L({ title: "Step Into Reading Cookbook", tags: ["DVD", "Good", "Christian Books & Bibles"], descriptionHtml: "<br>Condition: Good<br>Author/Artist:Rod Stewart<br>Binding: DVD<br>" }));
  assert.deepEqual([o.fields, o.lookup, o.review], [{ format: "DVD", condition: "Good" }, [], []]);
});
