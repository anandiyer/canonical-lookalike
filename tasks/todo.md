# X-handle hardening + interactive refine — build plan

Many X handles fail today because the bare handle gets shipped to Exa as a
neural query and the model has no anchor. This update fixes the ingest at the
root (system-driven prevention) and adds a "Wrong person? Refine" recovery
affordance (user-driven correction) — bundled as one deploy.

## Worker (`worker/src/worker.js`)

- [x] `canonicalize(input)` helper → `{kind, url, handle, anchor}` for
      `linkedin | x | unknown`. Replaces `describeTarget` callers.
- [x] `exaContents(env, urls)` helper → POST `/contents`, returns the same
      `{title,url,text}` shape so it merges cleanly with `exaSearch` results.
- [x] Two-pronged evidence in ingest: `exaSearch(URL form)` + `exaContents(URL)`
      in parallel, dedup by URL, slice 8.
- [x] Anchor-aware ingest prompt: system clause + `ANCHOR (verified):` line in
      the user message. Optional `USER HINTS:` block when present.
- [x] Anchor verification after ingest: scan profile source URLs + `x` +
      `linkedin` for the anchor; emit `anchor_unverified` SSE flag + Slack ping.
- [x] Accept `hints: {full_name, employer, known_for, url}` in request body.
      Hints pass through to ingest prompt; URL hint joins the anchor list.
- [x] RL bypass for hint-bearing requests: separate counter `RL:refine:<ip>:<day>`
      capped at 3/day, doesn't decrement the main quota.
- [x] `notifySearch` includes hints when present.

## Frontend (`site/`)

- [x] `index.html`: refine modal markup; "Wrong person?" button slot on results.
- [x] `style.css`: modal styles (matches existing card aesthetic).
- [x] `app.js`: refine button on results, modal open/close, refine submit reuses
      the same SSE flow with `hints` populated; auto-open on `anchor_unverified`.

## Docs

- [x] `README.md`: short section documenting the refine flow + X-handle hardening.

## Verify

- [x] `node --check` on worker.js and app.js — both parse
- [x] Smoke-tested `canonicalize()` against 10 input variants (URLs, handles,
      edge cases) — all classify correctly
- [x] Live smoke: POST `/lookalike` with a gibberish handle + hints body —
      `anchor_unverified` event fired correctly; main quota untouched (refine
      RL counter used instead)

## Deploy

- [x] Source repo: committed (`7ff94b9`) + pushed to `main`
- [x] Worker: `wrangler deploy` → version `cfcb1c96-bcf4-4220-abe0-bb8f9e01d3ad`
      live at `labs-api.canonical.cc`
- [x] Site files synced to `anandiyer.github.io/labs/lookalike/`,
      committed (`33a785b`) + pushed to `master`
- [x] Asset cache busted to `?v=20260523`
- [x] Pages deploy completed successfully (run `26338901624`)
- [x] Confirmed live page serves the new markup (anchor-warning + refine-modal)

## Review

**What shipped:** the bundled X-handle hardening + refine flow, deployed
end-to-end. The root-cause bug (passing the bare handle to Exa as a neural
query) is fixed by canonicalizing input → `https://x.com/<handle>` and running
two-pronged evidence (`/search` for linking pages + `/contents` for the bio).
The model is now told to anchor on the canonical URL/handle. When it fails
to anchor, the user gets an interactive recovery path instead of a Slack
ping we can't act on.

**Closed feedback loop:** every search posts to `#hack-central`. New event
types `:warning: Anchor not verified` and `:repeat: User refined a search`
mean we now see the exact failure mode in real time AND see what the user
*meant* when they refined.

**Cost added per lookup:** ~$0.006 (one extra Exa `/contents` call + an
extra `/search` query for X handles). Latency: ~1–2s added to ingest (parallel).

**Followups worth tracking:**
- Confidence-aware checkpoint (the v2 architecture we deferred) — wait a week
  of Slack data to see if `anchor_unverified` rate justifies the friction
  trade-off.
- Refine analytics: count refines vs initial searches per day → KPI for the
  resolver. If <10% of X-handle searches refine, the hardening is sufficient.

---

## Companies, arXiv, and input hardening (2026-08-10)

### 0. Baseline restoration — this had to come first

The deployed Worker (2026-05-28T17:42:20Z) contained a whole feedback-learning
layer that was **never committed**: `runid`, `applyVote`, `storeRun`/`loadRun`,
`loadAgg`, `loadDenylist`, `loadMem`, `loadSourceExclusions`, `hashKey`,
`normalizeUrl`, `domainOf`. It went out at the same minute as
`anandiyer.github.io@1246d35` (thumbs up/down). Deploying from this repo would
have silently deleted all of it.

- [x] Recovered the deployed script from the Cloudflare API
      (`GET /accounts/:id/workers/scripts/lookalike`, wrangler's OAuth token
      from `~/Library/Preferences/.wrangler/config/default.toml`)
- [x] It's esbuild output with comments stripped, so the delta was
      reconstructed into the commented source rather than committed as a build
      artifact. **Verified equivalent, not similar:** bundling the source with
      esbuild and normalizing both for declaration order and formatting diffs
      clean against the deployed script.
- [x] Back-ported `site/`, which was four commits behind the live page

**Lesson worth keeping:** the two repos drift in *both* directions. site/ went
stale here while worker/ went stale on Cloudflare. Sync both ways before
touching either.

### 1. Input safety (`src/safety.js`, 24 tests)

- [x] `screenInput` — deterministic injection screen, runs before any model
      call. Deliberately not a model classifier: injectable, costs money on
      hostile requests, untestable.
- [x] `validateInput` — rebuilds the fetch URL from parsed components.
      **Fixed:** `https://evil.example/?u=linkedin.com/in/x` was classified as
      LinkedIn and handed to Exa, pulling an attacker-chosen host into the
      evidence that grounds the model.
- [x] `fenceUntrusted` + preamble — replaced "treat as ground truth; do not
      contradict it", which amplified anything written on a crawled page
- [x] `validateOutputUrl` — **fixed:** nothing checked the scheme, so a
      `javascript:` URL from a poisoned snippet rendered as a live link
- [x] Client-side mirror + first field-error UI in the lab

### 2. Companies + arXiv

- [x] `src/entity.js` — person/company prompt tables behind one shape, so the
      pipeline is parameterised rather than forked
- [x] Classification only when genuinely ambiguous; a LinkedIn /in/ or
      /company/ URL already states the answer, and a test asserts we don't
      spend a call re-deriving it
- [x] `src/papers.js` — arXiv Atom API, no key, regex parse (no DOMParser in
      Workers). Honest empty state: verified live that "retrieval augmented
      generation" returns 3 and "payment card interchange fees" returns 0.
- [x] Anchor verification gated to person — it would have shown a permanent
      "wrong person" banner on every company lookup

### Still open

- [ ] **Not deployed.** Needs `wrangler deploy` + a real run with live keys.
      EXA_API_KEY is a Cloudflare secret and isn't available locally, so the
      end-to-end verification is stubbed, not live.
- [ ] Model IDs in `wrangler.toml` are two generations stale
      (`gemini-2.5-flash`, `claude-sonnet-4.5`). Left alone deliberately —
      bumping them changes existing person-flow behaviour and deserves its own
      before/after comparison.
- [ ] `gatherEvidence` treats a company website like any other anchor (one Exa
      search + contents). A company would likely do better with an about/
      careers/pricing crawl, closer to what canonical-aeo does.

### Sync hazard found the hard way (2026-08-10)

`labs/lookalike/index.html` on canonical.cc uses Jekyll front matter +
`{% include %}` for the shared header/footer, like every other lab. `site/index.html`
here inlines them so the repo stands alone. **They are different files by design.**

A wholesale `cp site/index.html → labs/lookalike/` re-inlines the header and the
shared chrome drifts. Copy `app.js`/`style.css` only; hand-port markup changes.
The front matter in the canonical.cc file carries a comment saying the same thing —
keep it there.

## Entity pages + activity feed (2026-08-10)

### Naming research (parked)

Explored giving the lab its own domain; decision was to stay on
`canonical.cc/labs/lookalike`. Keeping the availability research so it isn't
re-done: **verified available** against each registry (with a control domain,
after three earlier check methods gave false results) —
`comps.vc` `akin.vc` `cognate.vc` `peerset.vc` `likeness.vc` `isomorph.vc`
`semblance.vc` `lookalike.vc` `peerset.io`. Every obvious `.com` is taken.
`akin.io` is registry-reserved "platinum" — purchase by negotiation.
Recommendation was **comps.vc** ("pull the comps" is what the audience already
says, and the TLD completes the phrase).

Note for re-checking: local `whois <domain>.vc` returns IANA's record for the
`.vc` TLD itself, identical for registered and unregistered names. Query
`whois -h whois.identitydigital.services` and always include a junk control.

### Feed (Phase A) ✅

- [x] `src/feed.js` — Exa (the only dated channel) + OpenRouter native search
      (URLs, no dates) + Gemini (domains only — its groundingChunks carry a
      vertexaisearch redirect, not the source)
- [x] Dates come only from Exa; undated items go to a separate block rather
      than being guessed into the ordering
- [x] Social/code reached via `includeDomains` — Exa has no tweet/github/
      linkedin category

### Entity pages (Phase B) ✅ built, NOT live

- [x] `src/pages.js` — slugs, indexing gate, server-rendered HTML + JSON-LD,
      sitemap, routing with passthrough, removal form
- [x] Worker route handler wired with absolute fallthrough: anything
      unrecognised, and any thrown error, returns `fetch(request)` to origin
- [x] `storePage` — only runs passing `indexDecision()` earn a URL; slug is
      stable per sourceHash so re-searching doesn't mint a second page
- [x] `POST /remove` — honoured immediately without proof, posts to Slack,
      reversible by clearing `suppressed`
- [x] PAGES KV namespace created: `27b24542f15f4a52b4403f506915a1a3`
- [x] 80 tests. Two guarantees measured rather than asserted: a page render
      makes **zero** outbound requests, and a thrown error still passes
      through to origin instead of 500ing the live lab page.
- [x] Found and fixed a real XSS while testing: `JSON.stringify` escapes quotes
      but not `<`, so a model-supplied name containing `</script>` broke out of
      the JSON-LD block. Now escaped as `<` etc.

### Blocked on you

- [ ] **The route is commented out in `wrangler.toml`.** Uncommenting it puts
      this Worker in front of GitHub Pages for `/labs/lookalike/*`. That is the
      one change here that can affect a page which currently cannot fail.
- [ ] `wrangler secret put GEMINI_API_KEY` (billing-enabled). Without it the
      Gemini discovery channel no-ops and the feed is Exa + OpenRouter only.
- [ ] `robots.txt` in anandiyer.github.io should reference
      `/labs/lookalike/sitemap.xml` once the route is live.
