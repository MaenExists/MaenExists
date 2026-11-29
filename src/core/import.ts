/**
 * Parse free-form notebook text into pills.
 *
 *   Paragraphs separated by blank lines = one pill each.
 *   A trailing line starting with "—", "–", "--" or "- " is the source.
 *   A trailing line made only of #tags is the tag list.
 *   (Either order; both optional.)
 */

export interface ParsedPill {
  body: string;
  source: string;
  tags: string[];
}

const SOURCE_RE = /^\s*(?:—|–|--|-\s)\s*(.+)$/;
const TAGS_RE = /^\s*(#[\p{L}\p{N}_-]+\s*)+$/u;

export function parseNotebook(text: string): ParsedPill[] {
  const out: ParsedPill[] = [];
  for (const chunk of text.replace(/\r\n?/g, "\n").split(/\n\s*\n/)) {
    const lines = chunk.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
    let source = "";
    let tags: string[] = [];
    // Peel metadata lines off the end (at most one of each).
    for (let k = 0; k < 2 && lines.length > 1; k++) {
      const last = lines[lines.length - 1];
      const s = last.match(SOURCE_RE);
      if (!source && s) {
        source = s[1].trim();
        lines.pop();
      } else if (tags.length === 0 && TAGS_RE.test(last)) {
        tags = [...last.matchAll(/#([\p{L}\p{N}_-]+)/gu)].map((m) => m[1].toLowerCase());
        lines.pop();
      }
    }
    const body = lines.join("\n").trim();
    if (body) out.push({ body, source, tags });
  }
  return out;
}
