import { test } from "node:test";
import assert from "node:assert/strict";
import {
  slugify, resolveSlug, indexDecision, renderEntityPage, renderSitemap, handleSiteRequest, pathFor,
} from "../src/pages.js";
import worker from "../src/worker.js";

const memoryKV = (seed = {}) => {
  const store = new Map(Object.entries(seed));
  return {
    async get(k, t) { const v = store.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
    async put(k, v) { store.set(k, v); },
    async list({ prefix = "", limit = 1000 } = {}) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name })), list_complete: true };
    },
    _store: store,
  };
};

const PAGE = {
  kind: "person",
  slug: "jane-roe",
  input: "https://www.linkedin.com/in/janeroe",
  sourceHash: "abc123",
  confidence: 1,
  anchorUnverified: false,
  updatedAt: "2026-08-10T12:00:00.000Z",
  profile: {
    name: "Jane Roe", current_role: "CTO", current_company: "Northwind", location: "Seattle",
    arc: "Built data infrastructure, then founded Northwind.",
    linkedin: "https://www.linkedin.com/in/janeroe", x: "",
    traits: [{ axis: "career_arc", value: "infra operator turned founder", weight: 0.9 }],
  },
  matches: [
    { name: "Alan Turing", role: "Chief Scientist", company: "Bletchley", arc: "Codebreaking.", note: "similar arc", url: "https://bletchley.example/alan" },
    { name: "Grace Hopper", role: "Rear Admiral", company: "Navy", arc: "Compilers.", note: "adjacent", linkedin: "https://www.linkedin.com/in/gracehopper" },
  ],
  papers: [{ title: "Sparse Retrieval", url: "https://arxiv.org/abs/1", authors: ["Ada Lovelace"], year: "2024", category: "cs.IR" }],
  feed: { items: [{ title: "Northwind raises", url: "https://news.example/a", date: "2026-07-01", source: "news.example", about: "Jane Roe" }] },
};

/* ── slugs ───────────────────────────────────────────────────────────────── */

test("slugs are readable, safe and fold diacritics", () => {
  assert.equal(slugify("Jane Roe"), "jane-roe");
  assert.equal(slugify("Renée O'Brien"), "renee-obrien");
  assert.equal(slugify("Stripe, Inc."), "stripe-inc");
  assert.equal(slugify("  Multi   Space  "), "multi-space");
  assert.equal(slugify("日本語"), "");
  assert.equal(slugify("x".repeat(200)).length, 80);
});

test("a slug is stable for one entity and never stolen from another", () => {
  // Same entity, slug already assigned → keeps it. Inbound links depend on this.
  assert.equal(resolveSlug({ base: "jane-roe", sourceHash: "abc", taken: new Map([["jane-roe", "abc"]]) }), "jane-roe");
  // Different entity, same name → suffixed rather than taking over the URL.
  assert.equal(resolveSlug({ base: "jane-roe", sourceHash: "def456xyz", taken: new Map([["jane-roe", "abc"]]) }), "jane-roe-def456");
  // Unclaimed → plain.
  assert.equal(resolveSlug({ base: "jane-roe", sourceHash: "abc", taken: new Map() }), "jane-roe");
});

/* ── the indexing gate ───────────────────────────────────────────────────── */

test("the gate refuses to index anything unsafe to publish under a name", () => {
  assert.equal(indexDecision(PAGE).index, true);

  const cases = [
    [{ ...PAGE, anchorUnverified: true }, /not confirmed/],
    [{ ...PAGE, suppressed: true }, /removed/],
    [{ ...PAGE, confidence: 0.4 }, /low-confidence/],
    [{ ...PAGE, matches: [] }, /no matches/],
    [{ ...PAGE, profile: { ...PAGE.profile, name: "" } }, /no resolved name/],
    [null, /no page/],
  ];
  for (const [page, reason] of cases) {
    const d = indexDecision(page);
    assert.equal(d.index, false, `should not index: ${reason}`);
    assert.match(d.reason, reason);
  }
});

/* ── rendering ───────────────────────────────────────────────────────────── */

test("the page carries the head tags a crawler needs", () => {
  const html = renderEntityPage(PAGE);
  assert.match(html, /<title>Jane Roe — similar people/);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.canonical\.cc\/labs\/lookalike\/people\/jane-roe">/);
  assert.match(html, /<meta name="robots" content="index, follow">/);
  assert.match(html, /property="og:title"/);

  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/)[1]);
  assert.equal(ld["@type"], "Person");
  assert.equal(ld.name, "Jane Roe");
  assert.equal(ld.jobTitle, "CTO");
  assert.equal(ld.worksFor.name, "Northwind");
  assert.deepEqual(ld.sameAs, ["https://www.linkedin.com/in/janeroe"]);
});

test("a company page is an Organization, not a Person", () => {
  const html = renderEntityPage({ ...PAGE, kind: "company", profile: { ...PAGE.profile, name: "Northwind" } });
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/)[1]);
  assert.equal(ld["@type"], "Organization");
  assert.ok(!("jobTitle" in ld));
  assert.match(html, /similar companies/);
});

test("a gated page renders but says noindex", () => {
  const html = renderEntityPage({ ...PAGE, anchorUnverified: true });
  assert.match(html, /<meta name="robots" content="noindex, follow">/);
  // Still a usable page for whoever has the link — just not an indexed claim.
  assert.match(html, /Jane Roe/);
});

test("content is in the HTML, not assembled by JavaScript", () => {
  const html = renderEntityPage(PAGE);
  for (const needle of ["Alan Turing", "Grace Hopper", "Sparse Retrieval", "Northwind raises", "infra operator turned founder"]) {
    assert.ok(html.includes(needle), `missing from server-rendered HTML: ${needle}`);
  }
  assert.ok(!/<script src=/.test(html), "the page should not depend on client JS to render");
});

test("matches with their own page become internal links", () => {
  const linkedSlugs = new Map([["Alan Turing", { kind: "person", slug: "alan-turing" }]]);
  const html = renderEntityPage(PAGE, { linkedSlugs });
  // The internal link is the SEO mechanism — it makes the corpus a graph.
  assert.match(html, /<a href="\/labs\/lookalike\/people\/alan-turing">Alan Turing<\/a>/);
  // The one without a page yet stays plain text, not a broken link.
  assert.ok(!html.includes('href="/labs/lookalike/people/grace-hopper"'));
});

test("model-derived text is escaped", () => {
  const html = renderEntityPage({
    ...PAGE,
    profile: { ...PAGE.profile, name: '</title><script>alert(1)</script>', arc: 'x" onload="alert(1)' },
  });
  assert.ok(!html.includes("<script>alert(1)</script>"), "unescaped HTML reached the page");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes('onload="alert(1)'));
});

/* ── sitemap ─────────────────────────────────────────────────────────────── */

test("the sitemap lists only indexable pages", () => {
  const xml = renderSitemap([
    { kind: "person", slug: "a", updatedAt: "2026-08-01T00:00:00Z", index: true },
    { kind: "company", slug: "b", updatedAt: "2026-08-02T00:00:00Z", index: true },
    { kind: "person", slug: "hidden", updatedAt: "2026-08-03T00:00:00Z", index: false },
  ]);
  assert.match(xml, /people\/a/);
  assert.match(xml, /companies\/b/);
  assert.ok(!xml.includes("hidden"), "a noindex page must not be advertised in the sitemap");
  assert.match(xml, /<lastmod>2026-08-01<\/lastmod>/);
});

/* ── routing: the two guarantees ─────────────────────────────────────────── */

const seeded = () => memoryKV({
  "slug:person:jane-roe": "abc123",
  "page:abc123": JSON.stringify(PAGE),
});

const get = (path, env) =>
  handleSiteRequest(new Request(`https://www.canonical.cc${path}`), env);

test("an entity page is served from KV", async () => {
  const res = await get("/labs/lookalike/people/jane-roe", { PAGES: seeded() });
  assert.ok(res, "should have been handled");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(await res.text(), /Jane Roe/);
});

test("GUARANTEE: serving a page makes zero outbound requests", async () => {
  // Crawlers hit these thousands of times. A page view must never cost money.
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u) => { calls.push(String(u)); return new Response("{}"); };
  try {
    await get("/labs/lookalike/people/jane-roe", { PAGES: seeded() });
    assert.deepEqual(calls, [], `a page render made ${calls.length} outbound call(s)`);
  } finally {
    globalThis.fetch = real;
  }
});

test("GUARANTEE: anything we don't own passes through to origin", async () => {
  const env = { PAGES: seeded() };
  for (const path of [
    "/labs/lookalike/",             // the lab page itself
    "/labs/lookalike/app.js",       // its assets
    "/labs/lookalike/style.css",
    "/labs/lookalike/people/nobody",// looks like ours, no page behind it
    "/labs/aeo/",                   // another lab
    "/",                            // the site root
  ]) {
    assert.equal(await get(path, env), null, `should have passed through: ${path}`);
  }
  // And with no PAGES binding at all, behaviour is exactly as before.
  assert.equal(await get("/labs/lookalike/people/jane-roe", {}), null);
});

test("a thrown error still passes through rather than 500ing the lab page", async () => {
  const exploding = { PAGES: { get() { throw new Error("KV exploded"); } } };
  const real = globalThis.fetch;
  let passedThrough = false;
  globalThis.fetch = async () => { passedThrough = true; return new Response("origin page", { status: 200 }); };
  try {
    const res = await worker.fetch(new Request("https://www.canonical.cc/labs/lookalike/people/jane-roe"), exploding);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "origin page");
    assert.ok(passedThrough, "the request never reached the origin");
  } finally {
    globalThis.fetch = real;
  }
});

test("a suppressed page is 410 Gone and noindex", async () => {
  const env = { PAGES: memoryKV({
    "slug:person:jane-roe": "abc123",
    "page:abc123": JSON.stringify({ ...PAGE, suppressed: true }),
  }) };
  const res = await get("/labs/lookalike/people/jane-roe", env);
  // 410 rather than 404: it tells crawlers the URL is intentionally retired.
  assert.equal(res.status, 410);
  assert.match(res.headers.get("x-robots-tag"), /noindex/);
});

test("the removal link on every page actually resolves", async () => {
  // If this 404s, the opt-out is a dead link and the whole policy is theatre.
  const res = await get("/labs/lookalike/remove?slug=jane-roe&kind=people", { PAGES: seeded() });
  assert.ok(res, "the removal page must be handled, not passed through to a 404");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Remove this page/);
  assert.match(html, /people\/jane-roe/);
  assert.match(res.headers.get("x-robots-tag"), /noindex/);
});

test("the sitemap route renders from stored pages", async () => {
  const res = await get("/labs/lookalike/sitemap.xml", { PAGES: seeded() });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /xml/);
  assert.match(await res.text(), /people\/jane-roe/);
});

/* ── removal ─────────────────────────────────────────────────────────────── */

test("POST /remove suppresses the page immediately", async () => {
  const PAGES = seeded();
  const env = { ALLOWED_ORIGIN: "*", PAGES, RL: memoryKV() };
  const res = await worker.fetch(
    new Request("https://labs-api.canonical.cc/remove", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "jane-roe", kind: "people", reason: "this is me" }),
    }),
    env
  );
  assert.equal(res.status, 200);
  const stored = JSON.parse(await PAGES.get("page:abc123"));
  assert.equal(stored.suppressed, true);
  assert.ok(stored.suppressedAt, "the removal should be timestamped for review");
  // And the page is now gone from the sitemap.
  const xml = await (await get("/labs/lookalike/sitemap.xml", env)).text();
  assert.ok(!xml.includes("jane-roe"));
});

test("removing an unknown slug does not confirm whether it existed", async () => {
  const res = await worker.fetch(
    new Request("https://labs-api.canonical.cc/remove", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "never-existed", kind: "people" }),
    }),
    { ALLOWED_ORIGIN: "*", PAGES: seeded(), RL: memoryKV() }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});
