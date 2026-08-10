import { test } from "node:test";
import assert from "node:assert/strict";
import {
  slugify, resolveSlug, indexDecision, renderEntityPage, renderSitemap, handleSiteRequest, pathFor, extractShell,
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

/* A realistic lab page, for the shell extractor. */
const LAB_HTML = `<!doctype html><html><head>
<link rel="preconnect" href="https://fonts.example">
<link rel="stylesheet" href="/css/style.css?v=1">
<link rel="stylesheet" href="/labs/lookalike/style.css?v=2">
<link rel="icon" href="/favicon.ico">
<link rel="canonical" href="https://www.canonical.cc/labs/lookalike/">
</head><body>
<header id="header" class="fixed"><nav><a href="/labs/">LABS</a></nav></header>
<section class="search"><input id="input"></section>
<footer class="footer"><p>&copy; 2025 Canonical.</p></footer>
<script>document.getElementById("navToggle");</script>
</body></html>`;

const withShell = () => memoryKV({
  "slug:person:jane-roe": "abc123",
  "page:abc123": JSON.stringify(PAGE),
  "shell:v1": JSON.stringify({ fetchedAt: new Date().toISOString(), shell: extractShell(LAB_HTML) }),
});

test("the shell extractor takes chrome from a rendered lab page", () => {
  const sh = extractShell(LAB_HTML);
  assert.match(sh.header, /id="header"/);
  assert.match(sh.footer, /class="footer"/);
  assert.match(sh.navScript, /navToggle/);
  // Stylesheets, fonts and the favicon come across; the canonical link does not,
  // because an entity page must declare its own.
  assert.match(sh.links, /css\/style\.css/);
  assert.match(sh.links, /lookalike\/style\.css/);
  assert.match(sh.links, /preconnect/);
  assert.ok(!sh.links.includes('rel="canonical"'), "the lab's canonical must not be inherited");
  // The lab's own interactive markup must NOT come along.
  assert.ok(!sh.header.includes('id="input"'));
});

test("an entity page carries the lab's real chrome", async () => {
  const res = await get("/labs/lookalike/people/jane-roe", { PAGES: withShell() });
  const html = await res.text();
  assert.match(html, /<header id="header"/, "the shared site header is missing");
  assert.match(html, /<footer class="footer"/, "the shared footer is missing");
  assert.match(html, /lookalike\/style\.css/, "the lab stylesheet is missing");
  assert.match(html, /navToggle/, "the mobile nav would be inert");
  // And it declares its OWN canonical, not the lab's.
  assert.match(html, /<link rel="canonical" href="[^"]*people\/jane-roe">/);
  // Lab class names, so no new CSS is needed for these pages to match.
  for (const cls of ["hero", "stage", "card source-card", "results", "chips", "results-title"]) {
    assert.ok(html.includes(cls), `missing lab class: ${cls}`);
  }
});

test("GUARANTEE: a page render costs at most one origin fetch per hour", async () => {
  // Crawlers hit these thousands of times. With the shell warm the render is a
  // pure KV read; cold, it fetches the lab page ONCE and caches it.
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u) => { calls.push(String(u)); return new Response(LAB_HTML, { status: 200 }); };
  try {
    // Warm: nothing outbound at all.
    await get("/labs/lookalike/people/jane-roe", { PAGES: withShell() });
    assert.deepEqual(calls, [], `a warm render made ${calls.length} outbound call(s)`);

    // Cold: exactly one, to the lab page, and stored for next time.
    const cold = memoryKV({ "slug:person:jane-roe": "abc123", "page:abc123": JSON.stringify(PAGE) });
    await get("/labs/lookalike/people/jane-roe", { PAGES: cold });
    assert.equal(calls.length, 1, `a cold render made ${calls.length} calls`);
    assert.match(calls[0], /labs\/lookalike\/$/);
    assert.ok(await cold.get("shell:v1"), "the shell was not cached for the next request");

    calls.length = 0;
    await get("/labs/lookalike/people/jane-roe", { PAGES: cold });
    assert.deepEqual(calls, [], "the second render should reuse the cached shell");
  } finally {
    globalThis.fetch = real;
  }
});

test("a failed shell fetch renders the report anyway", async () => {
  // The report is the point; the chrome is dressing. A dead origin must not
  // turn an entity page into a 500.
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("origin down"); };
  try {
    const res = await get("/labs/lookalike/people/jane-roe", {
      PAGES: memoryKV({ "slug:person:jane-roe": "abc123", "page:abc123": JSON.stringify(PAGE) }),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Jane Roe/);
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
  const res = await get("/labs/lookalike/remove/people/jane-roe", { PAGES: seeded() });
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

test("relative lab assets are absolutized, or the page loses its styling", () => {
  /* The lab declares its own stylesheet relatively — href="style.css?v=…" —
     which resolves to /labs/lookalike/style.css there but to
     /labs/lookalike/companies/style.css on an entity page. That 404s, and the
     page renders with the site chrome and none of the lab's own styling. */
  const sh = extractShell(`<html><head>
    <link rel="stylesheet" href="style.css?v=9">
    <link rel="stylesheet" href="/css/style.css">
  </head><body><header id="header">h</header><footer class="footer">f</footer></body></html>`);
  assert.match(sh.links, /https:\/\/www\.canonical\.cc\/labs\/lookalike\/style\.css\?v=9/);
  // Root-relative and absolute URLs are left alone.
  assert.match(sh.links, /href="\/css\/style\.css"/);
});

test("Rocket Loader's script type is stripped, or the nav never runs", () => {
  // Cloudflare rewrites <script> to type="<token>-text/javascript" to defer it.
  // Copied onto a Worker-rendered page it would simply never execute.
  const sh = extractShell(`<html><head></head><body><header id="header">h</header>
    <script type="abc1234567890123-text/javascript">var t=document.getElementById("navToggle");</script>
    </body></html>`);
  assert.ok(!/-text\/javascript/.test(sh.navScript), "the deferred type survived");
  assert.match(sh.navScript, /navToggle/);
});

test("a lab page with no recoverable nav script still gets a working menu", () => {
  const sh = extractShell(`<html><head></head><body><header id="header">h</header></body></html>`);
  assert.match(sh.navScript, /navToggle/, "the hamburger would be inert");
});

test("sections are uniformly wrapped, so spacing comes from one rule", () => {
  /* The gap above "Related research" used to be a grid gap while the gap above
     the first heading was a card's bottom margin — same markup, different
     spacing depending on what preceded it. Every section is now an
     .entity-block, so one CSS rule governs all of them. */
  const html = renderEntityPage(PAGE);
  const blocks = html.match(/<section class="entity-block">/g) || [];
  assert.equal(blocks.length, 3, "matches, papers and feed should each be a block");
  // Every section heading lives inside one.
  const headings = html.match(/<h2 class="results-title">/g) || [];
  assert.equal(headings.length, blocks.length);
});

test("the page-metadata footer is not a card", () => {
  // It's the least important thing on the page and shouldn't compete with the
  // report — but its links still have to be reachable.
  const html = renderEntityPage(PAGE);
  assert.ok(!/class="card entity-footer"/.test(html), "the footer is still a card");
  assert.match(html, /<footer class="entity-meta">/);
  assert.match(html, /Run this search again/);
  assert.match(html, /remove\/people\/jane-roe/);
  assert.match(html, /Last updated 2026-08-10/);
});

test("entity-only styling is scoped so it cannot reach the lab", () => {
  const html = renderEntityPage(PAGE);
  assert.match(html, /<body class="entity-page">/);
});
