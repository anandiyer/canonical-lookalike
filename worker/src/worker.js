/* Lookalike Finder — Cloudflare Worker
   ----------------------------------------------------------------------------
   Runs the lookalike pipeline server-side, streaming progress to the browser as
   SSE. Rate-limited per IP/day via Workers KV so the lab stays free for everyone.

   HYBRID MODELS (all via OpenRouter — one key, no per-org TPM tier limits):
     • CHEAP tier  → mechanical steps: profile structuring (with web plugin) +
                     search-query generation.
     • STRONG tier → reasoning steps: trait extraction + candidate scoring.

   Secrets (set with `wrangler secret put`):  OPENROUTER_API_KEY, EXA_API_KEY
   Bindings (wrangler.toml):                   RL (KV namespace)
   Vars: ALLOWED_ORIGIN, MODEL_CHEAP, MODEL_STRONG, DAILY_LIMIT
*/

import {
  validateInput, validateHints, fenceUntrusted, validateOutputUrl,
  corpusHosts, UNTRUSTED_PREAMBLE,
} from "./safety.js";
import { promptsFor, classifyPrompt, topicsPrompt } from "./entity.js";
import { searchArxiv } from "./papers.js";
import { buildFeed } from "./feed.js";
import { handleSiteRequest, slugify, resolveSlug, indexDecision } from "./pages.js";
import { canonicalKey, hashKey } from "./identity.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const EXA_SEARCH_URL = "https://api.exa.ai/search";
const EXA_CONTENTS_URL = "https://api.exa.ai/contents";
// OpenRouter web plugin for the ingestion step (replaces Claude's built-in
// web_search). More results = more grounding evidence, so the model fills fewer
// fields from parametric memory (the source of "proximity" hallucinations).
const WEB_PLUGIN = { id: "web", max_results: 8 };
// Refine requests (anything with a `hints` body) bypass the daily limit but are
// capped separately to prevent abuse. One refine = one corrected search; three
// per IP per day is plenty.
const REFINE_LIMIT = 3;

/* How many lookalikes come back.
 *
 * MAX is a hard cap applied after scoring. MIN is a target, not a guarantee:
 * the prompts ask for at least this many, but a match is dropped if it has no
 * link that survives validateOutputUrl, and the pipeline will show four honest
 * matches before it pads to five with something it cannot source. The lever
 * that actually protects the floor is CANDIDATE_CAP below — the scorer can
 * only return five distinct entities if it was shown enough to find them. */
const MIN_MATCHES = 5;
const MAX_MATCHES = 10;

/* Candidates fed to the scorer. Raised with the match count: returning 10 of
   18 makes the scorer pick over half of everything it saw, which is how weak
   matches get promoted to fill a quota. 30 keeps 10 a genuine top third. */
const CANDIDATE_CAP = 30;

/* Report cache — the same input returns the same answer.
 *
 * The pipeline is not reproducible and cannot be made so: five model-written
 * queries fan into Exa neural search, where small wording differences produce
 * entirely different candidate pools, and temperature 0 is not deterministic on
 * current models anyway. Pinning temperature narrowed the spread but two
 * consecutive runs of one URL still returned disjoint match sets — which reads
 * as the tool degrading rather than as sampling.
 *
 * So the fix is to roll the dice ONCE per entity and keep the result. A repeat
 * search replays it; refreshing is a deliberate act.
 *
 * Bump the version whenever the recorded event shape changes: a v1 recording
 * replayed by v2 code half-renders, which is worse than a cache miss. */
const REPORT_VERSION = "v1";
const REPORT_TTL_SECONDS = 7 * 24 * 60 * 60;
const reportKey = (hash) => `report:${REPORT_VERSION}:${hash}`;

/* ── feedback-driven memory ───────────────────────────────────────────────
   Thumbs-down votes teach the retriever. Two independent signals:

     • a GLOBAL domain denylist — domains repeatedly voted down stop being
       retrieved for anyone (content farms, scraper mirrors, listicles)
     • a PER-SOURCE exclusion list — URLs voted down for one source person are
       suppressed only for that person, so a legitimate site that simply
       returned the wrong match isn't punished globally

   The allowlist is the safety valve: these domains host so many real people
   that a handful of bad matches must never take the whole domain out of the
   index. Without it, two thumbs-down on a LinkedIn result would blind the
   retriever to LinkedIn entirely. */
const DENYLIST_ALLOWLIST = new Set([
  "linkedin.com",
  "x.com",
  "twitter.com",
  "crunchbase.com",
  "github.com",
  "wikipedia.org",
  "bloomberg.com",
  "forbes.com",
  "techcrunch.com",
]);
// Two independent down-votes before a domain is dropped — one is noise.
const DENYLIST_THRESHOLD = 2;
// Exa caps excludeDomains, and an unbounded list would also mean an unbounded
// request body on every search.
const DENYLIST_MAX = 25;

export default {
  async fetch(request, env, ctx) {
    // ── public site route (www.canonical.cc/labs/lookalike/*) ────────────
    //
    // This Worker now sits in front of GitHub Pages for the lab's own path.
    // That page currently cannot fail, so the contract is absolute: anything
    // we don't positively recognise, and ANY error at all, falls through to
    // the origin. The worst outcome of a bug in here is "the normal lab page
    // loaded" — never a 500 on a live page.
    if (new URL(request.url).hostname.endsWith("canonical.cc") &&
        !new URL(request.url).hostname.startsWith("labs-api")) {
      try {
        const served = await handleSiteRequest(request, env, ctx);
        if (served) return served;
      } catch (err) {
        console.error("site route failed, passing through:", String(err?.message || err));
      }
      return fetch(request);
    }

    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    if (request.method !== "POST") return json({ error: "POST only" }, 405, cors);
    if (url.pathname === "/feedback") return handleFeedback(request, env, ctx, cors);
    if (url.pathname === "/remove") return handleRemove(request, env, ctx, cors);
    if (url.pathname !== "/lookalike") return json({ error: "not found" }, 404, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad json" }, 400, cors); }
    const input = (body.input || "").trim();
    if (!input) return json({ error: "missing input" }, 400, cors);

    // ── input safety ────────────────────────────────────────────────────
    // Deliberately the FIRST thing that happens, ahead of the rate limit and
    // well ahead of any model or fetch: a hostile request must cost nothing,
    // and a user who mistypes a URL must not be charged a lookup for it.
    // Everything downstream may now assume `target` is a validated,
    // reconstructed URL rather than anything the caller wrote.
    const target = validateInput(input);
    if (!target.ok) return json({ error: "invalid_input", reason: target.reason }, 400, cors);

    const checkedHints = validateHints(body.hints);
    if (!checkedHints.ok) return json({ error: "invalid_input", reason: checkedHints.reason }, 400, cors);
    const hints = checkedHints.hints;
    const isRefine = !!hints;

    // ── cached report ───────────────────────────────────────────────────
    //
    // Served BEFORE the rate limit and before any model call: a repeat search
    // is free, instant, and — the point of the whole thing — returns the same
    // answer it did last time. A refine (`hints`) always runs fresh, because
    // the user is telling us the stored answer was wrong.
    const sourceHash = hashKey(String(target.anchor || input).toLowerCase());
    if (!body.refresh && !body.hints && env.PAGES) {
      const hit = await env.PAGES.get(reportKey(sourceHash), "json").catch(() => null);
      if (hit?.events?.length) {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        const send = (obj) => writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

        (async () => {
          const limit = parseInt(env.DAILY_LIMIT || "3", 10);
          const ip = request.headers.get("CF-Connecting-IP") || "anon";
          const day = new Date().toISOString().slice(0, 10);
          const used = parseInt((await env.RL.get(`rl:${ip}:${day}`)) || "0", 10);
          // Fresh quota and a fresh runId — see the note in runPipeline.
          send({ type: "quota", remaining: Math.max(0, limit - used) });
          send({ type: "runid", runId: crypto.randomUUID() });
          send({ type: "cached", cachedAt: hit.cachedAt });
          for (const ev of hit.events) send(ev);
        })()
          .catch((err) => send({ type: "error", message: String(err?.message || err) }))
          .finally(() => writer.close());

        return new Response(readable, {
          headers: { ...cors, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
        });
      }
    }

    // ── rate limit ──────────────────────────────────────────────────────
    // Initial searches: N/IP/day (the public quota).
    // Refine requests (a follow-up with user hints to correct a bad result):
    // separate counter, capped at 3/IP/day so the user can always recover from
    // a wrong-person result even when their main quota is spent.
    const limit = parseInt(env.DAILY_LIMIT || "3", 10);
    const ip = request.headers.get("CF-Connecting-IP") || "anon";
    const day = new Date().toISOString().slice(0, 10);
    const rlKey = isRefine ? `rl:refine:${ip}:${day}` : `rl:${ip}:${day}`;
    const rlCap = isRefine ? REFINE_LIMIT : limit;
    const used = parseInt((await env.RL.get(rlKey)) || "0", 10);
    if (used >= rlCap)
      return json(
        {
          error: "rate_limited",
          resetHint: isRefine
            ? "you've used your refine attempts for today — quota resets at midnight UTC"
            : "your quota resets at midnight UTC",
        },
        429,
        cors
      );

    // count this lookup up front (prevents abuse via aborted requests). For
    // refines the main quota is untouched — `remaining` still reflects it.
    await env.RL.put(rlKey, String(used + 1), { expirationTtl: 60 * 60 * 36 });
    const mainUsed = isRefine
      ? parseInt((await env.RL.get(`rl:${ip}:${day}`)) || "0", 10)
      : used + 1;
    const remaining = Math.max(0, limit - mainUsed);

    // analytics: forward every search to Slack (#hack-central). Fire-and-forget
    // via waitUntil so it never delays or breaks the pipeline.
    notifySearch(env, ctx, { input, ip, day, remaining, hints, isRefine });

    // ── stream the pipeline ─────────────────────────────────────────────
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const send = (obj) => writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

    runPipeline({ input, target, hints, env, ctx, send, remaining, ip, day })
      .catch((err) => send({ type: "error", message: String(err.message || err) }))
      .finally(() => writer.close());

    return new Response(readable, {
      headers: { ...cors, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    });
  },
};

// ── pipeline ───────────────────────────────────────────────────────────────
async function runPipeline({ input, target, hints, env, ctx, send: rawSend, remaining, ip, day }) {
  /* Every event except the two that MUST be fresh on a replay:
     `quota` reflects the caller's remaining allowance right now, and `runid`
     ties a later thumbs vote to a specific run. Replaying either would report
     someone else's quota and merge two users' votes. */
  const recorded = [];
  const send = (ev) => {
    if (ev?.type !== "quota" && ev?.type !== "runid") recorded.push(ev);
    return rawSend(ev);
  };

  send({ type: "quota", remaining });
  // Correlates a later thumbs-up/down back to the run that produced the result,
  // so a vote can be attributed to a source person rather than floating free.
  // Sent before anything else can fail — the client stores it and attaches it
  // to every feedback POST.
  const runId = crypto.randomUUID();
  send({ type: "runid", runId });
  // Hybrid: cheap model for mechanical steps, strong model for reasoning.
  const CHEAP = env.MODEL_CHEAP || "google/gemini-2.5-flash";
  const STRONG = env.MODEL_STRONG || "anthropic/claude-sonnet-4.5";
  const notify = (m) => send({ type: "status", text: m });

  // 1 — ingest + structure profile  (CHEAP + web plugin + Exa grounding)
  send({ type: "stage", step: "ingest", state: "active" });
  send({ type: "status", text: "Reading the open web to reconstruct the profile…" });

  // Identify the verified anchor(s) the user gave us — the canonical URL/handle
  // we will ground every fact against. For X handles this is the single biggest
  // defense against picking the wrong person: instead of shipping a bare token
  // to Exa, we ship the canonical x.com/<handle> URL and fetch its contents.
  // `target` was validated and RECONSTRUCTED at the door; the hint URL was put
  // through the same gate by validateHints. Nothing here re-parses user text.
  const anchors = [target];
  if (hints?.url) {
    const ha = validateInput(hints.url);
    if (ha.ok) anchors.push(ha);
  }
  const primary = anchors[0];

  // Stable identity for "this source person", used to scope remembered
  // thumbs-down URLs. Keyed off the canonical anchor rather than the raw input
  // so the same person pasted two ways shares one memory.
  const sourceKey = primary.anchor || input;
  const sourceHash = hashKey(String(sourceKey).toLowerCase());

  // Two-pronged Exa evidence gathering:
  //   (a) /search neural over each anchor URL → pages that LINK TO the profile
  //       (podcast guests, Crunchbase, news, conference bios — the disambiguators)
  //   (b) /contents on the anchor URLs → the X/LinkedIn page text itself (bio,
  //       headline) which usually carries real name + employer.
  // Running these in parallel adds <2s and produces dramatically better grounding.
  const evidence = await gatherEvidence(env, anchors);

  const anchorLines = anchors.map((a) => `  • ${a.anchor}${a.url ? ` → ${a.url}` : ""}`).join("\n");
  const hintsBlock = hints ? fenceUntrusted("user_hints", hints) : null;
  const evidenceBlock = fenceUntrusted("evidence", evidence);

  // Which kind of thing is this?
  //
  // A LinkedIn /in/ or /company/ URL already says so — spending a model call to
  // re-derive what the URL states would be waste. Only a genuinely ambiguous
  // input (an X handle, which could be either) gets classified, and only from
  // the evidence we already fetched.
  let entity = target.entityHint;
  let classification = { entity, confidence: 1, why: `the URL shape says ${entity}` };
  if (entity === "ambiguous") {
    try {
      const c = await llmJSON(env, {
        model: CHEAP, max_tokens: 300, temperature: 0, notify,
        ...classifyPrompt({ anchor: primary.anchor, evidenceBlock }),
      });
      // "unclear" resolves to person: it's the original behaviour of this lab
      // and the safer default — a company scored as a person reads as an odd
      // result, while a person scored as a company reads as a broken tool.
      entity = c?.entity === "company" ? "company" : "person";
      classification = {
        entity,
        confidence: typeof c?.confidence === "number" ? c.confidence : 0.5,
        why: String(c?.why || "").slice(0, 200),
        uncertain: c?.entity === "unclear",
      };
    } catch {
      entity = "person";
      classification = { entity, confidence: 0.3, why: "couldn't classify — defaulted to person", uncertain: true };
    }
  }
  const P = promptsFor(entity);
  send({ type: "classified", ...classification });

  const profile = await llmJSON(env, {
    model: CHEAP,
    web: true,
    temperature: 0.1,
    max_tokens: 2400,
    notify,
    ...P.ingest({ anchorLines, hintsBlock, evidenceBlock }),
  });
  send({ type: "stage", step: "ingest", state: "done" });

  // Anchor verification: did the reconstructed profile actually reference the
  // anchor we asked it to? If not, the model picked up cross-talk evidence about
  // a different person. Flag it so the UI can auto-open the refine modal and so
  // the Slack analytics show us the exact failure pattern in real time.
  // Person-only: the check compares the profile's linkedin/x fields against the
  // anchor, and a company profile has neither shape nor the same failure mode
  // (a company site resolves to that company by construction — there is no
  // same-name cross-talk to catch). Running it for companies would produce a
  // warning banner that is always wrong.
  const anchorUnverified = entity === "person" && !verifyAnchor(profile, anchors);
  if (anchorUnverified) {
    send({
      type: "anchor_unverified",
      anchor: primary.anchor,
      reason: "The reconstructed profile does not reference the handle/URL you provided. We may have picked up the wrong person.",
    });
    notifyAnchorMiss(env, ctx, { input, anchor: primary.anchor, ip, day, profile });
  }

  // 2 — trait extraction  (STRONG — the key reasoning step)
  send({ type: "stage", step: "traits", state: "active" });
  send({ type: "status", text: `Distilling the traits that make this ${entity} distinctive…` });
  const traitsObj = await llmJSON(env, {
    model: STRONG,
    max_tokens: 1200,
    temperature: 0.2,
    notify,
    ...P.traits({ profile }),
  });
  const traits = traitsObj.traits || [];
  send({ type: "stage", step: "traits", state: "done" });
  const profileEvent = {
    name: profile.name,
    current_role: profile.current_role,
    current_company: profile.current_company,
    location: profile.location,
    arc: profile.arc || profile.company_description,
    linkedin: validateOutputUrl(profile.linkedin, corpusHosts(evidence)) || anchorURL(anchors, "linkedin-person"),
    x: validateOutputUrl(profile.x, corpusHosts(evidence)) || anchorURL(anchors, "x"),
    traits,
  };
  send({ type: "profile", profile: profileEvent });

  // 3 — query generation  (CHEAP — mechanical)
  send({ type: "stage", step: "queries", state: "active" });
  send({ type: "status", text: "Generating neural search queries across trait combinations…" });
  const qObj = await llmJSON(env, {
    model: CHEAP,
    max_tokens: 700,
    /* Pinned. Query generation and scoring were the only stages left at the
       provider default (~1.0), and they are precisely the two that decide WHICH
       entities come back. That is why the same input could return an identical
       profile and identical traits — both pinned — alongside a completely
       different match set on every run. Low but non-zero: the queries still
       need to explore, they just shouldn't be a different lottery each time. */
    temperature: 0.2,
    notify,
    ...P.queries({ profile, traits }),
  });
  const queries = (qObj.queries || []).slice(0, 5);
  send({ type: "stage", step: "queries", state: "done" });

  // 4 — candidate retrieval (Exa neural search, merged + deduped)
  send({ type: "stage", step: "retrieve", state: "active" });
  send({ type: "status", text: `Searching the web across ${queries.length} trait queries…` });
  // What past thumbs-down votes have taught us, applied at retrieval time:
  //   • denylist    — global, domain-level, suppressed for everyone
  //   • excludeUrls — this source person only, URL-level
  // Deliberately applied HERE and not during evidence gathering: the denylist
  // must never interfere with identifying the source person, only with who we
  // suggest as a match.
  const [denylist, excludeUrls] = await Promise.all([
    loadDenylist(env),
    loadSourceExclusions(env, sourceHash),
  ]);

  const seen = new Set();
  const candidates = [];
  const searches = await Promise.all(queries.map((q) => exaSearch(env, q, denylist).catch(() => [])));
  for (const results of searches) {
    for (const r of results) {
      const key = (r.url || r.title || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      if (r.url && excludeUrls.has(normalizeUrl(r.url))) continue;
      seen.add(key);
      candidates.push({
        title: r.title,
        url: r.url,
        author: r.author,
        text: (r.text || "").slice(0, 400),
      });
    }
  }
  // Cap how much we feed the scorer — keeps input well under tight TPM limits.
  candidates.length = Math.min(candidates.length, CANDIDATE_CAP);
  send({ type: "status", text: `Found ${candidates.length} candidates — scoring against the trait vector…` });
  send({ type: "stage", step: "retrieve", state: "done" });

  // Persist what this run actually did, so a vote arriving minutes later can be
  // resolved back to its source person. Fire-and-forget via ctx.waitUntil — a
  // KV write must not sit on the critical path of the user's stream.
  storeRun(env, ctx, {
    runId,
    ts: new Date().toISOString(),
    input,
    sourceKey,
    sourceHash,
    name: profile.name || "",
    queries,
    candidateUrls: candidates.map((c) => c.url).filter(Boolean),
  });

  // 5 — score + rank  (STRONG — nuanced reasoning over the trait vector)
  send({ type: "stage", step: "score", state: "active" });
  const scored = await llmJSON(env, {
    model: STRONG,
    // Sized for MAX_MATCHES, each carrying an arc, a per-axis breakdown and a
    // note. At the old 3200 a full ten-match answer truncates mid-JSON and the
    // whole stage fails, which reads as the pipeline breaking on its best runs.
    max_tokens: 8000,
    // Ranking the same candidates against the same traits should not move.
    temperature: 0,
    notify,
    ...P.score({
      profile, traits,
      candidatesBlock: fenceUntrusted("candidates", candidates),
      min: MIN_MATCHES, max: MAX_MATCHES,
    }),
  });
  let matches = (scored.matches || []).slice(0, MAX_MATCHES);
  matches.sort((a, b) => (b.score || 0) - (a.score || 0));

  // "Never invent a link" has always been in the prompt above. This is what
  // makes it true: a URL survives only if its host was actually retrieved or
  // is allowlisted, and only if the scheme is http(s). Before this, nothing
  // checked — a `javascript:` URL from a poisoned snippet reached the browser
  // and rendered as a live link. A match that loses every link is dropped
  // rather than shown unfollowable.
  const hosts = corpusHosts(candidates);
  matches = matches
    .map((m) => ({
      ...m,
      linkedin: validateOutputUrl(m.linkedin, hosts) || "",
      x: validateOutputUrl(m.x, hosts) || "",
      url: validateOutputUrl(m.url, hosts) || "",
    }))
    .filter((m) => m.linkedin || m.x || m.url);
  send({ type: "stage", step: "score", state: "done" });
  send({ type: "results", matches, entity, title: P.resultsTitle });

  // 6 — related research (arXiv, free, no key)
  //
  // Runs LAST and can only ever add. Everything above has already been sent, so
  // a failure here costs the user nothing they were waiting for — which is why
  // it is allowed to be best-effort rather than fatal.
  let lastPapers = [];
  let lastFeed = null;
  send({ type: "stage", step: "papers", state: "active" });
  send({ type: "status", text: "Looking for related research on arXiv…" });
  try {
    let topics = [];
    try {
      const t = await llmJSON(env, {
        model: CHEAP, max_tokens: 300, temperature: 0, notify,
        ...topicsPrompt({ entity, profile, traits }),
      });
      topics = Array.isArray(t?.topics) ? t.topics : [];
    } catch {
      // No topics means an honest empty block, not a failed run.
    }
    const { papers, reason } = await searchArxiv(topics, { limit: 6 });
    lastPapers = papers;
    send({ type: "papers", papers, topics, reason });
    send({ type: "stage", step: "papers", state: "done" });
  } catch (err) {
    send({ type: "papers", papers: [], topics: [], reason: "the research lookup failed this run" });
    send({ type: "stage", step: "papers", state: "done" });
  }

  // 7 — recent activity across the source and its matches
  //
  // Last stage, same best-effort contract as papers: everything above has
  // already streamed, so a failure here costs the user nothing they waited for.
  send({ type: "stage", step: "feed", state: "active" });
  try {
    const feedEntities = [
      { name: profile.name || primary.anchor },
      // role/company/url let the feed disambiguate a generic match name.
      ...matches.map((m) => ({ name: m.name, role: m.role, company: m.company, url: m.url })).filter((e) => e.name),
    ];
    const feed = await buildFeed(env, feedEntities, { notify });
    lastFeed = feed;
    send({ type: "feed", ...feed });
  } catch (err) {
    console.error("feed stage failed:", String(err?.message || err));
    send({ type: "feed", items: [], undated: [], sources: [], reason: "the activity lookup failed this run" });
  }
  send({ type: "stage", step: "feed", state: "done" });

  // Persist the entity page. Only successful, resolved runs earn a public URL —
  // indexDecision() is the same gate that decides whether it may be indexed, so
  // a page and its robots directive can never disagree.
  /* Canonical identity for this entity, stored but not yet read.
     `sourceHash` keys "this input"; this keys "this thing in the world", which
     is what a similarity graph has to be built on — two people can reach Uber
     by different URLs and must land on one node. Derived here, where every URL
     we trust has already been through validateOutputUrl, and recorded on the
     page so the graph can be built from the corpus that already exists rather
     than from a backfill that re-guesses identity from prose. */
  const identity = canonicalKey({
    kind: entity,
    urls: [...anchors.map((a) => a.url), profileEvent.linkedin, profileEvent.x],
    name: profileEvent.name,
    employer: profileEvent.current_company,
  });

  const page = {
    kind: entity,
    input,
    sourceHash,
    identity,
    profile: { ...profileEvent, traits },
    matches,
    papers: lastPapers,
    feed: lastFeed,
    anchorUnverified,
    confidence: classification.confidence,
    updatedAt: new Date().toISOString(),
  };
  if (indexDecision(page).index) {
    try {
      const url = await storePage(env, ctx, page);
      if (url) send({ type: "page", url });
    } catch (err) {
      // A page write must never fail a run the user already has results for.
      console.error("page store failed:", String(err?.message || err));
    }
  }

  if (env.PAGES) {
    try {
      await env.PAGES.put(
        reportKey(sourceHash),
        JSON.stringify({ cachedAt: new Date().toISOString(), input, events: recorded }),
        { expirationTtl: REPORT_TTL_SECONDS }
      );
    } catch (err) {
      // A cache write must never fail a run the user already has results for.
      console.error("report cache write failed:", String(err?.message || err));
    }
  }

  send({ type: "status", text: "" });
}

// ── helpers ─────────────────────────────────────────────────────────────────


// Pull the URL for a given kind out of the anchor list (used to fall back when
// the model didn't return a LinkedIn/X URL even though we know one exists).
function anchorURL(anchors, kind) {
  const hit = anchors.find((a) => a.kind === kind);
  return hit?.url || "";
}

// Two-pronged Exa evidence gathering. /search finds pages that LINK TO each
// anchor URL (podcast guests, Crunchbase, news, conference bios — the pages
// that disambiguate WHICH person owns this handle). /contents extracts the
// anchor pages themselves (X bio, LinkedIn headline). Together they give the
// model enough signal to correctly identify a person from just an X handle.
async function gatherEvidence(env, anchors) {
  const urls = anchors.map((a) => a.url).filter(Boolean);
  // For X handles, two complementary query phrasings ("url form" finds linking
  // pages; "quoted handle" finds tweets/mentions) maximize disambiguators.
  const searchQueries = anchors.flatMap((a) =>
    a.kind === "x"
      ? [a.url, `"@${a.handle}" twitter profile background`]
      : a.url ? [a.url] : []
  );

  const [contents, ...searches] = await Promise.all([
    urls.length ? exaContents(env, urls).catch(() => []) : Promise.resolve([]),
    ...searchQueries.map((q) => exaSearch(env, q).catch(() => [])),
  ]);

  // Merge: anchor-page contents first (highest signal), then search results.
  // Dedup by URL. Cap text length so we don't blow ingest token budget.
  const seen = new Set();
  const merged = [];
  for (const r of [...contents, ...searches.flat()]) {
    const key = (r.url || r.title || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push({ title: r.title, url: r.url, text: (r.text || "").slice(0, 500) });
    if (merged.length >= 10) break;
  }
  return merged;
}

// Did the reconstructed profile actually represent the person the user asked
// about? We treat this as innocent-until-proven-guilty:
//   (a) FAIL if the model returned a URL of the SAME kind as the anchor but
//       pointing to a DIFFERENT handle/slug — that's positive evidence of
//       wrong-person.
//   (b) FAIL if the result is essentially empty (no name + no career) for an
//       X-handle input — strong signal the handle couldn't be resolved at all.
//   (c) Otherwise PASS. Most LinkedIn inputs can never satisfy a positive
//       check because LinkedIn is auth-walled (Exa returns no LinkedIn URLs
//       in evidence), so requiring positive proof produces false positives
//       on every successful LinkedIn lookup.
function verifyAnchor(profile, anchors) {
  const primary = anchors[0];
  if (!primary) return true;

  // (a) contradicting URL of the same kind
  for (const a of anchors) {
    if (a.kind === "linkedin-person" && profile.linkedin) {
      const p = String(profile.linkedin).toLowerCase();
      if (!p.includes(`linkedin.com/in/${a.handle}`)) return false;
    }
    if (a.kind === "x" && profile.x) {
      const p = String(profile.x).toLowerCase();
      const h = a.handle.toLowerCase();
      if (!p.includes(`/${h}`) && !p.includes(`@${h}`)) return false;
    }
  }

  // (b) total resolution failure for X-handle inputs. (LinkedIn can be thin
  // for low-footprint people and still be the right person — don't trip on
  // sparseness alone.)
  if (primary.kind === "x") {
    const hasName = !!(profile.name || "").trim();
    const hasCareer = (profile.career_history || []).some((c) => c?.company);
    if (!hasName && !hasCareer) return false;
  }

  return true;
}


// POST /feedback — store quality feedback durably in KV (+ optional webhook).
//
// Two shapes arrive here: a free-text comment, and a per-result thumbs vote.
// Either alone is valid — requiring a comment would have made a thumbs-up
// impossible to record, which is exactly the bug this signature fixes.
async function handleFeedback(request, env, ctx, cors) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400, cors); }
  const verdict = body.verdict === "up" || body.verdict === "down" ? body.verdict : null;
  const comment = (body.comment || "").trim();
  if (!verdict && !comment) return json({ error: "empty feedback" }, 400, cors);

  // light anti-spam: cap feedback per IP per day. Higher than the comment-only
  // era allowed — a single session can legitimately vote on every result.
  const ip = request.headers.get("CF-Connecting-IP") || "anon";
  const day = new Date().toISOString().slice(0, 10);
  const fbKey = `fbc:${ip}:${day}`;
  const n = parseInt((await env.RL.get(fbKey)) || "0", 10);
  if (n >= 60) return json({ error: "rate_limited" }, 429, cors);
  await env.RL.put(fbKey, String(n + 1), { expirationTtl: 60 * 60 * 36 });

  const runId = String(body.runId || "").slice(0, 64);
  const resultUrl = String(body.resultUrl || "").slice(0, 500);
  // A vote only teaches the retriever when we can tie it to a specific result
  // in a specific run. Without both, it's still stored as feedback, just not
  // acted on — better than guessing which result was meant.
  if (verdict && runId && resultUrl) {
    await applyVote(env, { runId, resultUrl, verdict });
  }

  const record = {
    ts: new Date().toISOString(),
    ip,
    runId,
    verdict,
    resultUrl,
    input: String(body.input || "").slice(0, 300),
    target: String(body.target || body.resultName || "").slice(0, 120), // 'source' or a match name
    comment: comment.slice(0, 2000),
  };
  await env.RL.put(
    `fb:${record.ts}:${Math.random().toString(36).slice(2, 8)}`,
    JSON.stringify(record),
    { expirationTtl: 60 * 60 * 24 * 120 } // keep 120 days
  );
  if (env.FEEDBACK_WEBHOOK) {
    // Slack incoming webhooks need a {text|blocks} payload; everything else
    // (Make/Zapier/etc.) accepts the raw record. Backgrounded rather than
    // awaited — a slow Slack must not hold up the user's thumbs click.
    const isSlack = env.FEEDBACK_WEBHOOK.includes("hooks.slack.com");
    postWebhook(ctx, env.FEEDBACK_WEBHOOK, isSlack ? slackMessage(record) : record);
  }
  return json({ ok: true }, 200, cors);
}

/* ── feedback memory ──────────────────────────────────────────────────────
   All of this lives in the RL namespace under distinct key prefixes:

     run:<runId>          what one run retrieved        (120d)
     vote:<runId>:<hash>  one user's verdict per result (180d, idempotent)
     feedback:agg         global {domains:{d:count}}    (180d)
     runmem:<sourceHash>  per-source {up:[],down:[]}    (180d)
*/

/** Bare registrable-ish host, for domain-level aggregation. */
function domainOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Collapse the cosmetic variants of one URL so a vote lands on one key. */
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    u.searchParams.delete("ref"); // our own outbound ?ref=canonicalcc
    return u.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return String(url || "").toLowerCase();
  }
}

/* hashKey (djb2) now lives in identity.js, which needs the same function for
   its name-derived keys. Same implementation, same output — moved rather than
   copied, because two djb2s that drift would silently re-key every cached
   report and orphan every stored vote. */

async function loadMem(env, key) {
  try {
    return JSON.parse((await env.RL.get(key)) || "{}") || {};
  } catch {
    return {};
  }
}

async function loadAgg(env) {
  try {
    return JSON.parse((await env.RL.get("feedback:agg")) || "{}") || {};
  } catch {
    return {};
  }
}

async function loadRun(env, runId) {
  if (!runId) return null;
  try {
    return JSON.parse((await env.RL.get(`run:${runId}`)) || "null");
  } catch {
    return null;
  }
}

/** Domains with enough independent down-votes to stop retrieving globally. */
async function loadDenylist(env) {
  const agg = await loadAgg(env);
  return Object.entries(agg.domains || {})
    .filter(([d, c]) => c >= DENYLIST_THRESHOLD && !DENYLIST_ALLOWLIST.has(d))
    .sort((a, b) => b[1] - a[1])
    .slice(0, DENYLIST_MAX)
    .map(([d]) => d);
}

/** URLs voted down for THIS source person — suppressed only for them. */
async function loadSourceExclusions(env, sourceHash) {
  if (!sourceHash) return new Set();
  const mem = await loadMem(env, `runmem:${sourceHash}`);
  return new Set((mem.down || []).map(normalizeUrl));
}

function storeRun(env, ctx, record) {
  // Losing a run record costs a future vote, not this one.
  const p = env.RL.put(`run:${record.runId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 120 }).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

/**
 * Record a vote and fold it into both memories.
 *
 * Idempotent per (run, result): re-clicking the same thumb is a no-op, and
 * switching thumbs reverses the previous vote's effect rather than
 * double-counting it. Without that, a user toggling up/down could drive a
 * domain onto the global denylist single-handedly.
 */
async function applyVote(env, { runId, resultUrl, verdict }) {
  const nurl = normalizeUrl(resultUrl);
  const domain = domainOf(resultUrl);
  const voteKey = `vote:${runId}:${hashKey(nurl)}`;
  const prev = (await env.RL.get(voteKey)) || null;
  if (prev === verdict) return;

  const TTL = 60 * 60 * 24 * 180;

  // Global domain tally. Allowlisted domains are counted for nobody — see the
  // note on DENYLIST_ALLOWLIST.
  if (domain && !DENYLIST_ALLOWLIST.has(domain)) {
    const agg = await loadAgg(env);
    agg.domains = agg.domains || {};
    if (prev === "down") agg.domains[domain] = Math.max(0, (agg.domains[domain] || 0) - 1);
    if (verdict === "down") agg.domains[domain] = (agg.domains[domain] || 0) + 1;
    if (!agg.domains[domain]) delete agg.domains[domain];
    await env.RL.put("feedback:agg", JSON.stringify(agg), { expirationTtl: TTL });
  }

  // Per-source memory, so "not this person, for this person" is learnable.
  const run = await loadRun(env, runId);
  if (run?.sourceHash) {
    const memKey = `runmem:${run.sourceHash}`;
    const mem = await loadMem(env, memKey);
    mem.down = (mem.down || []).filter((u) => u !== nurl);
    mem.up = (mem.up || []).filter((u) => u !== nurl);
    if (verdict === "down") mem.down = [...mem.down, nurl].slice(-50);
    if (verdict === "up") mem.up = [...mem.up, nurl].slice(-50);
    await env.RL.put(memKey, JSON.stringify(mem), { expirationTtl: TTL });
  }

  await env.RL.put(voteKey, verdict, { expirationTtl: TTL });
}

// Forward a search request to Slack (#hack-central) for analytics. Reuses the
// existing FEEDBACK_WEBHOOK (both go to #hack-central); set SEARCH_WEBHOOK only
// to split them. A no-op if neither is set. Runs in the background via
// waitUntil so it never blocks or breaks the response.
function notifySearch(env, ctx, { input, ip, day, remaining, hints, isRefine }) {
  const webhook = env.SEARCH_WEBHOOK || env.FEEDBACK_WEBHOOK;
  if (!webhook) return;
  const lines = [
    isRefine ? ":repeat: *User refined a search*" : ":mag_right: *New Lookalike search*",
    `*Searched:* \`${String(input).slice(0, 300)}\``,
  ];
  if (hints) lines.push(`*Hints:* \`${JSON.stringify(hints).slice(0, 400)}\``);
  lines.push(`_${new Date().toISOString()} · IP ${ip} · ${remaining} left today_`);
  postWebhook(ctx, webhook, { text: lines.join("\n") });
}

// Fire when the reconstructed profile didn't reference the anchor. Lets us see
// exactly which inputs the resolver is failing on — closes the feedback loop
// in real time without waiting for the user to submit anything.
function notifyAnchorMiss(env, ctx, { input, anchor, ip, day, profile }) {
  const webhook = env.SEARCH_WEBHOOK || env.FEEDBACK_WEBHOOK;
  if (!webhook) return;
  postWebhook(ctx, webhook, {
    text: [
      ":warning: *Anchor not verified*",
      `*Searched:* \`${String(input).slice(0, 300)}\``,
      `*Expected anchor:* \`${anchor}\``,
      `*Model returned:* \`${String(profile?.name || "—").slice(0, 120)}\` ${profile?.linkedin ? `(${profile.linkedin})` : ""} ${profile?.x ? `(${profile.x})` : ""}`.trim(),
      `_${new Date().toISOString()} · IP ${ip}_`,
    ].join("\n"),
  });
}

// Fire-and-forget Slack/webhook POST via ctx.waitUntil so it never blocks the
// pipeline. Shared by all notify* helpers.
function postWebhook(ctx, webhook, payload) {
  const post = fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {/* non-fatal */});
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(post);
}

// Format a feedback record as a Slack mrkdwn message.
function slackMessage(r) {
  // A thumbs vote carries no comment, so every optional line is dropped rather
  // than rendered as an empty field — otherwise every vote posts a message with
  // a blank "*Comment:*" line and the channel becomes unreadable.
  const v = r.verdict === "up" ? " :thumbsup:" : r.verdict === "down" ? " :thumbsdown:" : "";
  return {
    text: [
      `:mag: *New Lookalike Finder feedback*${v}`,
      `*On:* ${r.target || "—"}`,
      r.resultUrl ? `*URL:* ${r.resultUrl}` : null,
      `*Searched:* \`${r.input || "—"}\``,
      r.comment ? `*Comment:* ${r.comment}` : null,
      `_${r.ts} · IP ${r.ip}_`,
    ].filter(Boolean).join("\n"),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One LLM call via OpenRouter (OpenAI-compatible chat completions), returning
// parsed JSON. `web: true` attaches the web plugin for the ingestion step.
async function llmJSON(env, { model, max_tokens, system, prompt, web, notify, temperature }) {
  const maxAttempts = 4;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        // Optional attribution headers for OpenRouter's dashboard/rankings.
        "HTTP-Referer": "https://canonical.cc/labs/lookalike",
        "X-Title": "Canonical Lookalike Finder",
      },
      body: JSON.stringify({
        model,
        max_tokens,
        // Low temperature on factual steps reduces creative gap-filling.
        ...(temperature != null ? { temperature } : {}),
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        // Ask for JSON; harmless if a model ignores it (extractJSON is the backstop).
        ...(web ? { plugins: [WEB_PLUGIN] } : { response_format: { type: "json_object" } }),
      }),
    });

    // 429 (rate limit) / 502 / 503 / 529 (overloaded): wait and retry.
    if ([429, 502, 503, 529].includes(res.status) && attempt < maxAttempts) {
      const ra = parseInt(res.headers.get("retry-after") || "", 10);
      const wait = Math.min(60, Number.isFinite(ra) && ra > 0 ? ra : 10 * attempt);
      if (notify) notify(`Model is rate-limited/busy — pausing ${wait}s, then retrying…`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`OpenRouter ${res.status}: ${t.slice(0, 200)}`);
    }
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || "";
    return extractJSON(text);
  }
}

async function exaSearch(env, query, excludeDomains) {
  const res = await fetch(EXA_SEARCH_URL, {
    method: "POST",
    headers: { "x-api-key": env.EXA_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      type: "auto",
      numResults: 6,
      // Feedback-driven denylist (only on candidate retrieval — evidence
      // gathering passes no list, so source identification stays unaffected).
      ...(excludeDomains && excludeDomains.length ? { excludeDomains } : {}),
      contents: { text: { maxCharacters: 500 } },
    }),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.results || [];
}

// Fetch the page text behind one or more URLs (Exa scrapes + extracts). Used
// to pull the X profile bio or LinkedIn headline directly during ingest — the
// single highest-signal piece of evidence for confirming who the user meant.
async function exaContents(env, urls) {
  const res = await fetch(EXA_CONTENTS_URL, {
    method: "POST",
    headers: { "x-api-key": env.EXA_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      urls,
      text: { maxCharacters: 1200 },
    }),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.results || [];
}

function extractJSON(text) {
  // strip code fences and pull the first balanced {...}
  const cleaned = text.replace(/```json|```/g, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("Model returned no JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function corsHeaders(origin, env) {
  const allow = env.ALLOWED_ORIGIN || "*";
  const ok = allow === "*" || allow.split(",").map((s) => s.trim()).includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? (allow === "*" ? "*" : origin) : allow.split(",")[0].trim(),
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

/* ── entity pages ─────────────────────────────────────────────────────────
   Written only from runs that pass indexDecision(). Two keys per entity:

     slug:<kind>:<slug>  → sourceHash   (the lookup a request resolves through)
     page:<sourceHash>   → the payload  (what gets rendered)

   Keyed on sourceHash rather than slug so re-searching the same entity updates
   its existing page instead of creating a second one under a near-identical
   name. */
async function storePage(env, ctx, page) {
  if (!env.PAGES) return null;

  const base = slugify(page.profile?.name) || page.sourceHash;

  // Does this entity already own a URL? If so keep it — inbound links and
  // whatever ranking the page has accumulated are attached to that slug, and
  // silently moving it would throw both away.
  const existing = await env.PAGES.get(`owner:${page.sourceHash}`);
  let slug = existing;

  if (!slug) {
    const taken = new Map();
    const holder = await env.PAGES.get(`slug:${page.kind}:${base}`);
    if (holder) taken.set(base, holder);
    slug = resolveSlug({ base, sourceHash: page.sourceHash, taken });
  }

  const stored = { ...page, slug };
  const write = Promise.all([
    env.PAGES.put(`page:${page.sourceHash}`, JSON.stringify(stored)),
    env.PAGES.put(`slug:${page.kind}:${slug}`, page.sourceHash),
    env.PAGES.put(`owner:${page.sourceHash}`, slug),
  ]);
  // Awaited when we can, but never allowed to hold up the stream if the
  // invocation is ending — ctx.waitUntil keeps it alive either way.
  if (ctx?.waitUntil) ctx.waitUntil(write);
  await write;

  return `https://www.canonical.cc/labs/lookalike/${page.kind === "company" ? "companies" : "people"}/${slug}`;
}

/* POST /remove — the opt-out.
 *
 * Honoured immediately and without proof. That asymmetry is deliberate: a false
 * removal costs us one page, a false retention costs a real person a public
 * profile they didn't ask for and can't correct. Every removal posts to Slack
 * so it can be reviewed and reversed by hand if it turns out to be abuse. */
async function handleRemove(request, env, ctx, cors) {
  const body = await request.json().catch(() => ({}));
  const kind = body.kind === "companies" || body.kind === "company" ? "company" : "person";
  const slug = String(body.slug || "").slice(0, 120).toLowerCase();
  if (!slug) return json({ error: "missing slug" }, 400, cors);
  if (!env.PAGES) return json({ ok: true }, 200, cors);

  const key = await env.PAGES.get(`slug:${kind}:${slug}`);
  if (!key) return json({ ok: true }, 200, cors); // nothing to remove; don't confirm existence

  const page = await env.PAGES.get(`page:${key}`, "json");
  if (page) {
    await env.PAGES.put(`page:${key}`, JSON.stringify({ ...page, suppressed: true, suppressedAt: new Date().toISOString() }));
  }

  if (env.FEEDBACK_WEBHOOK) {
    postWebhook(ctx, env.FEEDBACK_WEBHOOK, {
      text: `:no_entry: *Lookalike page removal requested*\n<https://www.canonical.cc/labs/lookalike/${kind === "company" ? "companies" : "people"}/${slug}|${slug}> (${kind})` +
        `\n_Honoured immediately. Reverse by clearing \`suppressed\` on \`page:${key}\`._` +
        (body.reason ? `\n> ${String(body.reason).slice(0, 300)}` : ""),
    });
  }
  return json({ ok: true }, 200, cors);
}
