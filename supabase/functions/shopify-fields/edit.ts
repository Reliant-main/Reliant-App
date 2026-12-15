// Checks a correction typed on the Shopify listings to check page before it goes to Shopify.
// Only author, genre and subgenre can be changed there. Blanks are left alone, except that saving a genre
// with no subgenre clears the old subgenre, so "Romance" can't stay behind on a travel book.
import { GENRES } from "./rules.ts";
export const FICTION = ["Mystery", "Thriller & Suspense", "Romance", "Paranormal Romance", "Historical Fiction", "Science Fiction", "Fantasy", "Action & Adventure", "Inspirational Fiction", "Westerns", "Classics", "Graphic Novels"];
const AGES = ["Ages 0-2", "Ages 2-4", "Ages 5-6", "Ages 6-7", "Ages 7-8", "Ages 8-11"], TEEN = ["Ages 12-14", "Ages 15-18"];
export const subgenresFor = (g: string) => g === "Fiction" ? FICTION : g === "Children's Books" ? AGES : g === "Teen & Young Adult" ? TEEN : g === "History" ? ["United States"] : [];

export function checkEdit(b: any): { id: number; inputs: object[]; clearSubgenre: boolean } | { error: string } {
  const id = Number(b?.product_id); if (!Number.isSafeInteger(id) || id <= 0) return { error: "That listing number isn't right." };
  const text = (v: unknown) => typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (b.author != null && !Array.isArray(b.author)) return { error: "The author list isn't right." };
  const author = (b.author ?? []).map(text).filter(Boolean), genre = text(b.genre), subgenre = text(b.subgenre);
  if (author.length > 10 || author.some((a: string) => a.length > 120 || /[<>]/.test(a))) return { error: "Check the author names: up to 10, and no symbols like < or >." };
  if (genre && !GENRES.includes(genre)) return { error: "Pick a genre from the list." };
  if (subgenre && !subgenresFor(genre).includes(subgenre)) return { error: "That subgenre doesn't go with that genre." };
  const inputs: object[] = [], add = (key: string, type: string, value: string) => inputs.push({ ownerId: `gid://shopify/Product/${id}`, namespace: "book", key, type, value });
  if (author.length) add("author", "list.single_line_text_field", JSON.stringify(author));
  if (genre) add("genre", "single_line_text_field", genre);
  if (subgenre) add("subgenre", "single_line_text_field", subgenre);
  return inputs.length ? { id, inputs, clearSubgenre: !!genre && !subgenre } : { error: "Fill in an author or a genre first." };
}
