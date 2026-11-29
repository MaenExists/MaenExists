# Project: MaenExists

MaenExists is Maen's lifelong store of **pills**: quotes, lessons and insights compressed
into one or two sentences. They're meant to be more effective than an essay that carries the same idea.
It continues the paper notebook "Some pills I like" as a digital system, reachable from anywhere.

## Goals
- **Zero-friction capture:** log in once per device, then type, press ⌘↵, and it's saved. Drafts are never lost.
- **Smart retrieval:** find pills by what you have or what you need, even when you've forgotten the
  wording. Hybrid lexical + semantic search with explainable results.
- **Lifetime durability:** D1 is the live store; the nightly export to git is the archive. Plain JSON, no lock-in.
- **Owner-only writes:** one password and a secret `/write`. Pills are public by default and can be private one by one.

## Design
- Same palette as before: dark by default, a single green accent (#00802b), Inter + JetBrains Mono.
- Ledger layout: structure comes only from 1px horizontal and vertical lines. No shadows, gradients or cards.

## Tech Stack
- Astro static UI with vanilla TS (`src/client/app.ts`)
- Cloudflare Pages Functions (`functions/api/[[route]].ts` → `src/server/api.ts`)
- Cloudflare D1 (`migrations/`), Workers AI `@cf/baai/bge-m3`
- Retrieval engine: `src/core/retrieval/` (pure TS, unit tested)
