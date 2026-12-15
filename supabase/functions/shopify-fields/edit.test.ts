import { test } from "node:test";
import assert from "node:assert/strict";
import { checkEdit } from "./edit.ts";
const bad = (b: object) => assert.ok("error" in checkEdit(b), JSON.stringify(b));
test("corrections: only author, genre and subgenre of one product", () => {
  const r: any = checkEdit({ product_id: 5, author: [" Ann  Lee ", ""], genre: "Fiction", subgenre: "Mystery", price: "1", sku: "x" });
  assert.deepEqual(r.inputs.map((i: any) => [i.ownerId, i.namespace, i.key, i.value]), [["gid://shopify/Product/5", "book", "author", '["Ann Lee"]'], ["gid://shopify/Product/5", "book", "genre", "Fiction"], ["gid://shopify/Product/5", "book", "subgenre", "Mystery"]]);
  bad({ product_id: "5/../6", genre: "Fiction" }); bad({ product_id: 5 }); bad({ product_id: 5, genre: "Made up" }); bad({ product_id: 5, genre: "Travel", subgenre: "Mystery" }); bad({ product_id: 5, author: ["<b>"] }); bad({ product_id: 5, author: "Ann" });
});
test("a genre saved without a subgenre clears the old one", () => {
  assert.equal((checkEdit({ product_id: 5, genre: "Travel" }) as any).clearSubgenre, true);
  assert.equal((checkEdit({ product_id: 5, genre: "Fiction", subgenre: "Mystery" }) as any).clearSubgenre, false);
  assert.equal((checkEdit({ product_id: 5, author: ["Ann Lee"] }) as any).clearSubgenre, false);
});
