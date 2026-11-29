# MaenExists — Some pills I like

A personal store of **pills**: quotes and lessons compressed into one or two
sentences. Capture from anywhere in seconds, then find them again by describing
what you need, even if you've forgotten the words.

- **Stack:** Astro (static UI) · Cloudflare Pages Functions · D1 (SQLite) · Workers AI (`@cf/baai/bge-m3` embeddings)
- **Visibility:** pills are public by default. Any pill can be marked private; private pills are visible only after login.
- **Login:** `/write` (not linked, noindexed). One owner, one password.

## How retrieval works

Every query runs two searches, then fuses them (`src/core/retrieval/engine.ts`):

| Stage | What it does |
| --- | --- |
| Analysis | Unicode normalization (Indic scripts safe), stopwords (negations kept), Porter stemming |
| Lexical | BM25F over body / source / tags. Each query term is expanded via prefix (search-as-you-type) and trigram-Dice fuzzy matching (typos). Scores are weighted by how much of the query's IDF mass a pill covers |
| Dense | Cosine between query and pill embeddings (int8-quantized: the scale cancels out of cosine, ~1 KB per pill). Hits must pass a per-query z-score gate and a per-model absolute floor, so "nothing matches" really returns nothing |
| Fusion | Weighted Reciprocal Rank Fusion (`Σ w / (60 + rank)`), with the lexical vote scaled by coverage |
| Diversity | MMR re-ranking that demotes near-paraphrases only |

Also included: spell-correction (corpus words by edit distance, used only when its embedding lands closer to a real pill than the typed query's), related pills (z-gated nearest neighbours), a deterministic daily pill, and `#tag` and `"exact phrase"` operators.
Each result shows why it matched (`sem 0.61`, `lex #1`).

If the model is down or slow (4 s timeout), saving and lexical search keep working.
Missing embeddings can be backfilled later with "embed now".

## Setup (once)

```bash
npm install
npx wrangler login
npx wrangler d1 create maenexists            # paste database_id into wrangler.toml
npm run db:migrate                           # apply migrations to remote D1
npm run hash-password -- --new               # prints a strong password + its hash
npx wrangler pages secret put ADMIN_PASSWORD_HASH --project-name maenexists
npx wrangler pages secret put EXPORT_TOKEN --project-name maenexists   # any long random string
```

For the nightly backup, add repo secrets `SITE_URL` and `EXPORT_TOKEN` (same value).
See `.github/workflows/backup.yml`. While this repo is public, the backup contains public pills only.

## Local development

```bash
npm run db:migrate:local
echo 'ADMIN_PASSWORD_HASH=<hash from npm run hash-password>' > .dev.vars
npm run dev:api          # real Pages Functions + local D1 on :8788 (Workers AI runs remotely)
npm run dev              # optional: Astro UI with hot reload on :4321, proxies /api to :8788
npm test                 # node:test; the API tests run real SQL via a node:sqlite D1 shim
```

## Using it

- `/` focus search · `n` new pill · `⌘/Ctrl+Enter` save · `Esc` clear search
- Click a pill to see related pills
- Bulk import: paste notebook text, one pill per paragraph. Optional trailing lines `— source` and `#tag #tag`
- `exit everywhere` revokes all sessions

## Security model

- PBKDF2-SHA256 password hash (100k iterations, the Workers maximum). No hash configured means login is disabled; there are no fallbacks.
- Sessions are random 256-bit tokens. D1 stores only their SHA-256. Cookies are `__Host-` prefixed, `HttpOnly`, `Secure`, `SameSite=Strict`, with a 180-day sliding expiry.
- Login rate limit: 5 attempts per IP per 15 min and 100 globally per hour, counted atomically in D1 *before* the password is checked.
- Mutations require a custom header and a same-origin `Origin`. CSP and HSTS are set via `public/_headers`. User text is only ever rendered as text, never as HTML.

MIT licensed.
