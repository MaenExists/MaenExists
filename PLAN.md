# Plan: MaenExists

## Completed
- [x] Pivot from blog to pills store (blog and old /write studio removed on 2026-11-29; history kept in git)
- [x] Hybrid retrieval engine: BM25F + fuzzy/prefix, int8 dense, z-gating, coverage-weighted RRF, MMR
- [x] Calibrated on real bge-m3 output (corpus centering tried and rejected; see commit ab1b926)
- [x] D1 schema, pills API, PBKDF2 auth, D1 sessions, atomic rate limit, CSRF, export
- [x] Ledger UI: live search, capture, inline edit, private flag, related, daily pill, tags, bulk import
- [x] Nightly git backup workflow (public pills only while the repo is public)
- [x] Domain aligned to maenexists.pages.dev in config
- [x] Production live: remote D1, secrets (ADMIN_PASSWORD_HASH, EXPORT_TOKEN), Workers AI
- [x] UI redesign: brutalist instrument panel with film layer (boot, grain, timecode, scramble)
- [x] Owner login moved to /write (2026-11-29); noindex/no-store headers on /write/
- [x] Query spell-correction: edit distance over visible corpus words, verified by embedding both
      (real bge-m3: "habbit" 0.44 junk -> 0.66 right pill; "lazy" left alone)

## In Progress

## Next
- [ ] Import the paper notebook ("Some pills I like")
- [ ] Decide on the private-pill backup: private repo, or keep public-only
- [ ] Passkey (WebAuthn) login as a second factor or password replacement
- [ ] Spaced resurfacing: bring back pills you haven't seen in a while
- [ ] PWA share target: share text from any app straight into capture

## Notes
- Workers Free has a 10 ms CPU limit. PBKDF2 login and cold index builds can exceed it.
  The Workers Paid plan ($5/mo, 30 s CPU) is recommended.
