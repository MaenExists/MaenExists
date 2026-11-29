import assert from "node:assert/strict";
import { it } from "node:test";
import { parseNotebook } from "../src/core/import.ts";

it("parses notebook paragraphs with optional source and tags lines", () => {
  const text = `The obstacle is the way.
— Marcus Aurelius
#stoic #mindset

Read less, reread more.

Two lines
of one pill
#learning
-- Me, 2026

   

Ends here.`;
  assert.deepEqual(parseNotebook(text), [
    { body: "The obstacle is the way.", source: "Marcus Aurelius", tags: ["stoic", "mindset"] },
    { body: "Read less, reread more.", source: "", tags: [] },
    { body: "Two lines\nof one pill", source: "Me, 2026", tags: ["learning"] },
    { body: "Ends here.", source: "", tags: [] },
  ]);
});

it("a single-line pill that looks like metadata stays a pill", () => {
  assert.deepEqual(parseNotebook("— just a dash quote"), [{ body: "— just a dash quote", source: "", tags: [] }]);
});
