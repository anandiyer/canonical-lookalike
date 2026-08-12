/* Reverse-chronological activity feed for an entity and its matches.
 *
 * Three retrieval channels, because no single one covers the ground:
 *
 *   Exa          — the backbone. The only channel that returns a DATE.
 *   OpenRouter   — native web search; returns real URLs + titles, no dates.
 *   Gemini       — Google-grounded; returns DOMAINS ONLY (see below).
 *
 * WHY GEMINI CAN'T SUPPLY FEED ITEMS DIRECTLY
 * Its groundingChunks carry `web.uri` as a vertexaisearch.cloud.google.com
 * redirect, never the real source; only `web.title` holds the bare domain.
 * Resolving each redirect costs one subrequest, and the Worker's per-invocation
 * budget can't absorb that on top of the pipeline. So Gemini is used for
 * DISCOVERY — it tells us which domains are currently publishing about the
 * entity — and Exa then turns those domains into dated items. That is an honest
 * use of what it actually returns rather than a pretence that it cites.
 *
 * THE DATE RULE — the whole integrity of "reverse chronological"
 * Dates come only from Exa metadata. A model is never asked when something was
 * published and is never believed if it volunteers one. Exa's own publishedDate
 * is documented as "an estimate... from parsing HTML content", so it is treated
 * and labelled as approximate. Items we cannot date are NOT guessed into a
 * position — they go to a separate `undated` list the UI renders below the
 * timeline. An invented ordering would make the feature quietly wrong, which is
 * worse than a shorter feed.
 */

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const EXA_CONTENTS_URL = "https://api.exa.ai/contents";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/models";

// How far back a "latest activity" feed should reach.
const WINDOW_MONTHS = 18;
// Per-entity and overall caps. The scorer's snippets already cost tokens; this
// block is about breadth, not depth.
const PER_QUERY_RESULTS = 8;
const MAX_ITEMS = 30;

/* Domains worth targeting explicitly.
   Exa has NO tweet/github/linkedin category — the documented set is company,
   publication, news, personal site, financial report, people — so social and
   code have to be reached with includeDomains instead. */
const SOCIAL_DOMAINS = ["x.com", "twitter.com", "github.com", "linkedin.com", "substack.com", "medium.com"];

/* ── pure helpers (exported for tests) ──────────────────────────────────── */

/** ISO date N months ago, for Exa's startPublishedDate. */
export function windowStart(now, months = WINDOW_MONTHS) {
  const d = new Date(now);
  d.setMonth(d.getMonth() - months);
  return d.toISOString().slice(0, 10);
}

/** Coarse source label from a URL, for the UI badge. */
export function classifySource(url) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "web";
  }
  if (host === "x.com" || host === "twitter.com") return "X";
  if (host === "github.com") return "GitHub";
  if (host === "linkedin.com") return "LinkedIn";
  if (host.endsWith("substack.com")) return "Substack";
  if (host.endsWith("medium.com")) return "Medium";
  if (host === "arxiv.org") return "arXiv";
  if (host.endsWith("youtube.com") || host === "youtu.be") return "YouTube";
  return host;
}

/** "2026-08" → for month grouping in the UI. Null for undatable input. */
export function monthKey(date) {
  const s = String(date || "");
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : null;
}

const normalize = (url) => {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const p of ["ref", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
      u.searchParams.delete(p);
    }
    return u.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return String(url || "").toLowerCase();
  }
};

/* Tokens that identify an entity in text: its name, and its bare domain if the
   name looks like one ("weaviate.io" → also "weaviate"). */
export function entityTokens(name) {
  const raw = String(name || "").trim().toLowerCase();
  if (!raw) return [];
  const tokens = new Set([raw]);
  const bare = raw.replace(/^www\./, "").replace(/\.(com|io|ai|co|dev|org|net|app|so|vc)$/g, "");
  if (bare && bare !== raw) tokens.add(bare);
  // Drop corporate suffixes so "Stripe, Inc." matches "Stripe".
  const stripped = raw.replace(/[,.]?\s*(inc|llc|ltd|limited|corp|corporation|gmbh|sa|plc)\.?$/i, "").trim();
  if (stripped && stripped !== raw) tokens.add(stripped);
  return [...tokens].filter((t) => t.length >= 3);
}

/**
 * Is this item actually about the entity it was retrieved for?
 *
 * THE RELEVANCE GATE. Exa's neural search on "latest news about X" drifts:
 * asked for recent Weaviate news it returned "Pakistani startup supplies robot
 * training data to US AI firms" — recent, on-topic for the sector, and nothing
 * to do with the company. A feed that quietly mixes in sector news is worse
 * than a short one, because the user reads every row as being about the subject.
 *
 * So an item must name the entity somewhere we can check: title, snippet, or
 * its own URL. Anything from the entity's own domain counts automatically —
 * a company's own blog post is about the company whether or not it repeats its
 * name. Everything else is dropped rather than shown as if verified.
 */
export function isAboutEntity(item, tokens, context) {
  if (!tokens?.length) return true;
  const haystack = `${item.title || ""} ${item.snippet || ""}`.toLowerCase();
  let host = "";
  try {
    host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, "");
  } catch { /* an unparseable URL contributes no host */ }

  const onOwnDomain = tokens.some((t) => host.includes(t.replace(/\s+/g, "")));
  // A company's own site, blog, GitHub org or changelog is about that company
  // whether or not the page repeats its name.
  if (onOwnDomain) return true;

  const named = tokens.some((t) => haystack.includes(t));
  if (!named) return false;

  /* SECOND GATE, for names that are also ordinary words.
   *
   * Naming the entity is not enough when the name is generic. Searching a match
   * called "Lantern" returned "Lantern Pharma to Announce Earnings" and a
   * "'Lanterns' Trailer Reveals Sinestro" — both name it, neither is it. So when
   * a caller supplies context (what the entity actually does), at least one of
   * those words must appear too. Without context we fall back to the name alone,
   * which is the right default for the searched entity: the user told us who
   * they meant, and we have their profile to disambiguate elsewhere. */
  if (!context?.length) return true;
  return context.some((c) => haystack.includes(c));
}

/* Words that say what an entity does, used to disambiguate a generic name.
   Stop-words are stripped so "the" and "for" can't satisfy the gate. */
const STOP = new Set(["the", "and", "for", "with", "that", "from", "into", "your", "our", "inc", "llc", "ltd", "company", "startup", "platform", "solutions", "technologies"]);
export function contextTokens(exclude, ...texts) {
  // The name itself MUST be excluded. A match's `company` is very often just its
  // name again, and letting that through made the gate self-satisfying: "Lantern
  // Pharma" passed because "lantern" counted as its own disambiguator.
  const banned = new Set((exclude || []).flatMap((t) => t.split(/[^a-z0-9]+/i)).map((t) => t.toLowerCase()));
  return [...new Set(
    texts.join(" ").toLowerCase().split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w) && !banned.has(w))
  )].slice(0, 8);
}

/**
 * Merge every channel's results into one timeline.
 *
 * Dated items sort newest-first. Undated items are returned separately rather
 * than being sorted to the top or bottom of the timeline — either would be a
 * claim about when they happened, and we don't know.
 */
export function mergeFeed(raw, { max = MAX_ITEMS } = {}) {
  const seen = new Map();

  for (const item of raw || []) {
    if (!item?.url || !item?.title) continue;
    const key = normalize(item.url);
    if (!key) continue;

    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, { ...item, url: item.url, source: classifySource(item.url) });
      continue;
    }
    // Same URL from two channels: keep the one that carries a date, and union
    // the entities it's attributed to so a shared item shows both.
    if (!existing.date && item.date) existing.date = item.date;
    if (item.about && !existing.aboutAll?.includes(item.about)) {
      existing.aboutAll = [...(existing.aboutAll || [existing.about]), item.about].filter(Boolean);
    }
  }

  const all = [...seen.values()].map((i) => ({ ...i, about: i.aboutAll?.join(", ") || i.about }));
  const dated = all.filter((i) => monthKey(i.date));
  const undated = all.filter((i) => !monthKey(i.date));

  dated.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  // The timeline is capped; the undated list is capped separately and smaller,
  // because it is a footnote to the feed rather than part of it.
  return { items: dated.slice(0, max), undated: undated.slice(0, 10) };
}

/* ── channels ───────────────────────────────────────────────────────────── */

/* Exa sometimes returns a result with no title, or with the URL as its title —
   which renders as a raw link in the timeline. Derive something readable from
   the last path segment instead, which is nearly always the article slug. */
export function readableTitle(rawTitle, url) {
  const t = String(rawTitle || "").trim();
  if (t && !/^https?:\/\//i.test(t)) return t.slice(0, 200);
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    // No path to work with — the bare host is the honest label, and a hostname
    // should not be title-cased into "Example.com".
    if (!seg) return u.hostname.replace(/^www\./, "");
    const words = decodeURIComponent(seg)
      .replace(/\.(html?|php|aspx?)$/i, "")
      .replace(/[-_]+/g, " ")
      .trim();
    if (!words) return u.hostname.replace(/^www\./, "");
    return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 200);
  } catch {
    return t.slice(0, 200);
  }
}

const shape = (r, about) => ({
  title: readableTitle(r.title, r.url),
  url: r.url,
  // ONLY ever Exa's estimate. Never a model's opinion.
  date: /^\d{4}-\d{2}-\d{2}/.test(String(r.publishedDate || "")) ? String(r.publishedDate).slice(0, 10) : null,
  author: r.author ? String(r.author).slice(0, 120) : "",
  snippet: String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 220),
  about,
});

async function exaPass(env, { query, about, since, includeDomains, category, tokens, context }) {
  const res = await fetch(EXA_SEARCH_URL, {
    method: "POST",
    headers: { "x-api-key": env.EXA_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      type: "auto",
      numResults: PER_QUERY_RESULTS,
      startPublishedDate: since,
      ...(category ? { category } : {}),
      ...(includeDomains?.length ? { includeDomains } : {}),
      contents: { text: { maxCharacters: 300 } },
    }),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return (data.results || [])
    .map((r) => shape(r, about))
    // A "latest news about X" search that returns something never mentioning X
    // is sector noise, not activity. Drop it.
    .filter((i) => isAboutEntity(i, tokens, context));
}

/**
 * OpenRouter native web search → real URLs, no dates.
 *
 * `engine:"native"` is MANDATORY. Without it OpenRouter's web plugin falls back
 * to Exa, which means this channel silently becomes a duplicate of the Exa pass
 * above while still being billed as a model call.
 */
async function openrouterDiscover(env, { name, about }) {
  if (!env.OPENROUTER_API_KEY) return [];
  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://canonical.cc/labs/lookalike",
      "X-Title": "Canonical Lookalike Finder",
    },
    body: JSON.stringify({
      model: env.MODEL_CHEAP || "google/gemini-2.5-flash",
      max_tokens: 700,
      // Pinned like every other call: an unpinned discovery pass makes the feed
      // shuffle between runs for no reason the user can see.
      temperature: 0,
      plugins: [{ id: "web", engine: "native", max_results: 8 }],
      messages: [
        {
          role: "user",
          content:
            `Find the most recent news, posts, announcements and articles about ${name}. ` +
            `List what you find. Do not state publication dates — they are resolved separately.`,
        },
      ],
    }),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const annotations = data.choices?.[0]?.message?.annotations || [];
  const tokens = entityTokens(name);
  return annotations
    .filter((a) => a?.type === "url_citation" && a.url_citation?.url)
    .map((a) => ({
      title: readableTitle(a.url_citation.title, a.url_citation.url),
      url: a.url_citation.url,
      date: null, // resolved via Exa below, never taken from the model
      author: "",
      snippet: String(a.url_citation.content || "").replace(/\s+/g, " ").trim().slice(0, 220),
      about,
    }))
    .filter((i) => isAboutEntity(i, tokens));
}

/**
 * Gemini grounded search → DOMAINS only (see the file header).
 * Returns bare hostnames for Exa to turn into dated items.
 */
async function geminiDiscoverDomains(env, { name }) {
  if (!env.GEMINI_API_KEY) return [];
  const model = env.ENGINE_GEMINI || "gemini-3.5-flash";
  try {
    const res = await fetch(`${GEMINI_API}/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `What are the most recent news items and posts about ${name}?` }] }],
        tools: [{ google_search: {} }],
        // Grounding metadata is only attached on a clean finish; a tight budget
        // truncates and drops it, which reads identically to "no results".
        generationConfig: { temperature: 0, maxOutputTokens: 4000 },
      }),
    });
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    const chunks = json?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const DOMAINISH = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
    return [...new Set(
      chunks
        .map((c) => String(c?.web?.title || "").trim().toLowerCase())
        .filter((t) => DOMAINISH.test(t))
    )].slice(0, 6);
  } catch {
    return [];
  }
}

/** Recover dates for URLs that arrived without one. Exa is the only source. */
async function resolveDates(env, items) {
  const undated = items.filter((i) => !i.date).slice(0, 20);
  if (!undated.length) return items;

  try {
    const res = await fetch(EXA_CONTENTS_URL, {
      method: "POST",
      headers: { "x-api-key": env.EXA_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ urls: undated.map((i) => i.url), text: { maxCharacters: 1 } }),
    });
    if (!res.ok) return items;
    const data = await res.json().catch(() => ({}));
    const dateByUrl = new Map();
    for (const r of data.results || []) {
      if (r?.url && /^\d{4}-\d{2}-\d{2}/.test(String(r.publishedDate || ""))) {
        dateByUrl.set(normalize(r.url), String(r.publishedDate).slice(0, 10));
      }
    }
    return items.map((i) => (i.date ? i : { ...i, date: dateByUrl.get(normalize(i.url)) || null }));
  } catch {
    return items;
  }
}

/* ── orchestration ──────────────────────────────────────────────────────── */

/**
 * Build the feed for a source entity and its matches.
 *
 * Every channel is individually failable: one going down shortens the feed, it
 * never fails the run. Callers treat this as best-effort by construction.
 *
 * @param entities [{ name, about, primary }] — source first, then matches
 */
export async function buildFeed(env, entities, { now = new Date().toISOString(), notify } = {}) {
  if (!env.EXA_API_KEY || !entities?.length) {
    return { items: [], undated: [], sources: [], asOf: now, reason: "no sources available" };
  }

  const since = windowStart(now);
  const source = entities[0];
  const sourceTokens = entityTokens(source.name);
  /* Top matches only, not all of them. Each one costs its own Exa round trip
     in the slowest stage of the pipeline, so covering all ten would more than
     double the wait for activity that is already best-effort. The frontend
     says "top matches" rather than "its matches" because of this line. */
  const matches = entities.slice(1, 5);
  const settled = (p) => p.then((v) => v).catch(() => []);

  if (notify) notify(`Gathering recent activity for ${source.name}…`);

  // Source entity: broad news + a social/code sweep + model-discovered URLs.
  const sourceWork = [
    settled(exaPass(env, { query: `latest news and announcements about ${source.name}`, about: source.name, since, category: "news", tokens: sourceTokens })),
    settled(exaPass(env, { query: `${source.name} posts updates announcements`, about: source.name, since, includeDomains: SOCIAL_DOMAINS, tokens: sourceTokens })),
    settled(openrouterDiscover(env, { name: source.name, about: source.name })),
  ];

  // Matches get one cheap pass each — breadth without multiplying cost by five.
  // Matches get name + context, because a match's name is whatever the scorer
  // called it — often a single ordinary word with no profile behind it.
  const matchWork = matches.map((m) => {
    const tokens = entityTokens(m.name);
    const context = contextTokens(tokens, m.role || "", m.company || "");
    if (m.url) { try { tokens.push(new URL(m.url).hostname.toLowerCase().replace(/^www\./, "")); } catch {} }
    const qualifier = (m.role || "").split(/[^a-z0-9]+/i).slice(0, 4).join(" ");
    return settled(exaPass(env, {
      query: `latest news about ${m.name}${qualifier ? ` (${qualifier})` : ""}`,
      about: m.name, since, category: "news", tokens, context,
    }));
  });

  const domains = await settled(geminiDiscoverDomains(env, { name: source.name }));
  // Gemini's contribution: the domains currently publishing about this entity,
  // turned into dated items by Exa.
  const geminiWork = domains.length
    ? [settled(exaPass(env, { query: source.name, about: source.name, since, includeDomains: domains, tokens: sourceTokens }))]
    : [];

  const batches = await Promise.all([...sourceWork, ...matchWork, ...geminiWork]);
  const raw = batches.flat();

  const dated = await resolveDates(env, raw);
  const { items, undated } = mergeFeed(dated);

  return {
    items,
    undated,
    sources: [...new Set(items.concat(undated).map((i) => i.source))].slice(0, 12),
    asOf: now,
    since,
    reason: items.length || undated.length ? null : "nothing published recently that we could find",
  };
}
