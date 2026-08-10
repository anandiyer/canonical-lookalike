import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeFeed, classifySource, monthKey, windowStart, buildFeed, entityTokens, isAboutEntity, contextTokens, readableTitle } from "../src/feed.js";

/* ── the date rule ───────────────────────────────────────────────────────── */

test("dated items sort newest first", () => {
  const { items } = mergeFeed([
    { title: "old", url: "https://a.com/1", date: "2025-01-02", about: "X" },
    { title: "new", url: "https://a.com/3", date: "2026-08-01", about: "X" },
    { title: "mid", url: "https://a.com/2", date: "2026-02-15", about: "X" },
  ]);
  assert.deepEqual(items.map((i) => i.title), ["new", "mid", "old"]);
});

test("undated items are separated, never guessed into the timeline", () => {
  // This is the load-bearing behaviour. Sorting an undated item to the top or
  // the bottom is a claim about when it happened, and we don't know.
  const { items, undated } = mergeFeed([
    { title: "dated", url: "https://a.com/1", date: "2026-01-01", about: "X" },
    { title: "no date", url: "https://a.com/2", date: null, about: "X" },
    { title: "junk date", url: "https://a.com/3", date: "sometime last year", about: "X" },
  ]);
  assert.deepEqual(items.map((i) => i.title), ["dated"]);
  assert.deepEqual(undated.map((i) => i.title).sort(), ["junk date", "no date"]);
});

test("a malformed date never becomes a position in the timeline", () => {
  for (const bad of ["", null, undefined, "2026", "yesterday", "01/02/2026", 20260101]) {
    const { items, undated } = mergeFeed([{ title: "t", url: "https://a.com/x", date: bad, about: "X" }]);
    assert.equal(items.length, 0, `"${bad}" was treated as a real date`);
    assert.equal(undated.length, 1);
  }
  // But a full ISO date is accepted.
  assert.equal(mergeFeed([{ title: "t", url: "https://a.com/x", date: "2026-08-10", about: "X" }]).items.length, 1);
});

/* ── merge + dedupe ──────────────────────────────────────────────────────── */

test("the same URL from two channels merges, keeping the date and both entities", () => {
  const { items } = mergeFeed([
    { title: "piece", url: "https://a.com/story?utm_source=x", date: null, about: "Stripe" },
    { title: "piece", url: "https://a.com/story#section", date: "2026-05-01", about: "Adyen" },
  ]);
  assert.equal(items.length, 1, "tracking params and fragments must not defeat dedupe");
  assert.equal(items[0].date, "2026-05-01", "the dated copy's date must survive");
  assert.match(items[0].about, /Stripe/);
  assert.match(items[0].about, /Adyen/);
});

test("items without a url or title are dropped", () => {
  const { items, undated } = mergeFeed([
    { title: "", url: "https://a.com/1", date: "2026-01-01" },
    { title: "t", url: "", date: "2026-01-01" },
    { title: "ok", url: "https://a.com/2", date: "2026-01-01" },
  ]);
  assert.equal(items.length + undated.length, 1);
});

test("the timeline is capped and the undated list is capped separately", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    title: `t${i}`, url: `https://a.com/${i}`, date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`, about: "X",
  }));
  const none = Array.from({ length: 40 }, (_, i) => ({ title: `u${i}`, url: `https://b.com/${i}`, date: null, about: "X" }));
  const { items, undated } = mergeFeed([...many, ...none]);
  assert.equal(items.length, 30);
  assert.equal(undated.length, 10);
});

/* ── labelling ───────────────────────────────────────────────────────────── */

test("sources are labelled from the host", () => {
  const cases = [
    ["https://x.com/someone/status/1", "X"],
    ["https://twitter.com/someone", "X"],
    ["https://github.com/org/repo", "GitHub"],
    ["https://www.linkedin.com/posts/abc", "LinkedIn"],
    ["https://blog.substack.com/p/x", "Substack"],
    ["https://arxiv.org/abs/1", "arXiv"],
    ["https://www.techcrunch.com/2026/x", "techcrunch.com"],
    ["not a url", "web"],
  ];
  for (const [url, label] of cases) assert.equal(classifySource(url), label, url);
});

test("month keys group only real dates", () => {
  assert.equal(monthKey("2026-08-10"), "2026-08");
  assert.equal(monthKey("2026-08"), "2026-08");
  assert.equal(monthKey("nonsense"), null);
  assert.equal(monthKey(null), null);
});

test("the window start is a real ISO date in the past", () => {
  const start = windowStart("2026-08-10T00:00:00Z", 18);
  assert.match(start, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(start < "2026-08-10");
  assert.equal(start.slice(0, 7), "2025-02");
});

/* ── orchestration, with every upstream stubbed ──────────────────────────── */

function stub(handler) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return handler(String(url), init) || new Response("{}", { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const ENV = { EXA_API_KEY: "k", OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "k" };

test("no Exa key means an honest empty feed, not an error", async () => {
  const r = await buildFeed({}, [{ name: "X" }]);
  assert.deepEqual(r.items, []);
  assert.match(r.reason, /no sources/);
});

test("every channel failing degrades the feed rather than the run", async () => {
  const { restore } = stub(() => new Response("boom", { status: 500 }));
  try {
    const r = await buildFeed(ENV, [{ name: "Stripe" }]);
    assert.deepEqual(r.items, []);
    assert.deepEqual(r.undated, []);
    assert.match(r.reason, /nothing published recently/);
  } finally {
    restore();
  }
});

test("Exa is asked for a bounded window and the social domains it has no category for", async () => {
  const { calls, restore } = stub((url) =>
    url.includes("api.exa.ai/search")
      ? new Response(JSON.stringify({ results: [{ title: "t", url: "https://a.com/1", publishedDate: "2026-07-01" }] }), { status: 200 })
      : new Response("{}", { status: 200 })
  );
  try {
    await buildFeed(ENV, [{ name: "Stripe" }], { now: "2026-08-10T00:00:00Z" });
    const searches = calls.filter((c) => c.url.includes("api.exa.ai/search"));
    assert.ok(searches.length >= 2);
    for (const s of searches) {
      assert.match(s.body.startPublishedDate, /^\d{4}-\d{2}-\d{2}$/, "every pass must be date-bounded");
    }
    const social = searches.find((s) => s.body.includeDomains?.includes("github.com"));
    assert.ok(social, "social/code domains must be targeted explicitly — Exa has no category for them");
    assert.ok(social.body.includeDomains.includes("x.com"));
    assert.ok(social.body.includeDomains.includes("linkedin.com"));
  } finally {
    restore();
  }
});

test("OpenRouter is forced to native search, or it silently duplicates the Exa pass", async () => {
  const { calls, restore } = stub(() => new Response(JSON.stringify({ results: [], choices: [{ message: { annotations: [] } }] }), { status: 200 }));
  try {
    await buildFeed(ENV, [{ name: "Stripe" }]);
    const or = calls.find((c) => c.url.includes("openrouter.ai"));
    assert.ok(or, "the OpenRouter channel did not run");
    assert.deepEqual(or.body.plugins, [{ id: "web", engine: "native", max_results: 8 }]);
  } finally {
    restore();
  }
});

test("a model-supplied date is never trusted; Exa resolves it instead", async () => {
  const { restore } = stub((url) => {
    if (url.includes("openrouter.ai")) {
      return new Response(JSON.stringify({
        choices: [{ message: { annotations: [
          // The model volunteers a date in the title. It must not become the
          // item's date — only Exa's metadata may.
          { type: "url_citation", url_citation: { url: "https://news.example/story", title: "Stripe ships something (published 2020-01-01)" } },
        ] } }],
      }), { status: 200 });
    }
    if (url.includes("api.exa.ai/contents")) {
      return new Response(JSON.stringify({ results: [{ url: "https://news.example/story", publishedDate: "2026-06-15" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  });
  try {
    const r = await buildFeed(ENV, [{ name: "Stripe" }]);
    const item = r.items.find((i) => i.url.includes("news.example"));
    assert.ok(item, "the model-discovered URL was lost");
    assert.equal(item.date, "2026-06-15", "the date must come from Exa, not the model's text");
  } finally {
    restore();
  }
});

test("Gemini contributes domains, which Exa turns into dated items", async () => {
  const { calls, restore } = stub((url) => {
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({
        candidates: [{
          groundingMetadata: {
            groundingChunks: [
              { web: { title: "techcrunch.com", uri: "https://vertexaisearch.cloud.google.com/redirect/abc" } },
              { web: { title: "Not A Domain", uri: "https://vertexaisearch.cloud.google.com/redirect/def" } },
            ],
          },
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  });
  try {
    await buildFeed(ENV, [{ name: "Stripe" }]);
    const domainPass = calls.find((c) => c.url.includes("api.exa.ai/search") && c.body.includeDomains?.includes("techcrunch.com"));
    assert.ok(domainPass, "Gemini's discovered domain was not searched");
    // The vertexaisearch redirect must never be used as a source URL, and a
    // non-domain title must not be treated as one.
    assert.ok(!JSON.stringify(calls).includes("vertexaisearch"));
    assert.ok(!domainPass.body.includeDomains.includes("Not A Domain"));
  } finally {
    restore();
  }
});

test("matches get a pass too, and items are attributed to who they're about", async () => {
  const { calls, restore } = stub((url, init) => {
    if (!url.includes("api.exa.ai/search")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    const body = JSON.parse(init.body);
    // Echo the searched name into the title so the relevance gate is satisfied,
    // as a real result about that entity would be.
    const name = String(body.query || "").replace(/latest news about /i, "");
    return new Response(JSON.stringify({ results: [{ title: `${name} in the news`, url: `https://a.com/${name}`, publishedDate: "2026-07-01" }] }), { status: 200 });
  });
  try {
    const r = await buildFeed(ENV, [{ name: "Stripe" }, { name: "Adyen" }, { name: "Checkout" }]);
    const searched = calls.filter((c) => c.url.includes("api.exa.ai/search")).map((c) => JSON.stringify(c.body.query));
    assert.ok(searched.some((q) => q.includes("Adyen")), "a match got no feed pass");
    assert.ok(searched.some((q) => q.includes("Checkout")));
    assert.ok(r.items.some((i) => i.about === "Adyen"), "items must say which entity they're about");
  } finally {
    restore();
  }
});

/* ── the relevance gate ──────────────────────────────────────────────────── */

test("entity tokens cover the name, its bare domain and corporate suffixes", () => {
  assert.deepEqual(entityTokens("Weaviate"), ["weaviate"]);
  assert.ok(entityTokens("weaviate.io").includes("weaviate"));
  assert.ok(entityTokens("Stripe, Inc.").includes("stripe"));
  assert.deepEqual(entityTokens(""), []);
  // Too-short tokens are dropped — a two-letter match would hit everything.
  assert.deepEqual(entityTokens("X"), []);
});

test("sector noise that never mentions the entity is dropped", () => {
  // The exact failure this gate exists for: retrieved as "latest Weaviate news",
  // genuinely recent, on-topic for the sector, and nothing to do with Weaviate.
  const noise = {
    title: "Pakistani startup World Context supplies robot training data to US AI firms",
    snippet: "A startup supplying robot training data...",
    url: "https://nukta.com/pakistani-startup-world-context-us",
  };
  assert.equal(isAboutEntity(noise, entityTokens("Weaviate")), false);
});

test("an item is kept when it names the entity, or comes from its own domain", () => {
  const tokens = entityTokens("weaviate.io");
  assert.ok(isAboutEntity({ title: "Weaviate raises a Series B", snippet: "", url: "https://tc.example/x" }, tokens));
  assert.ok(isAboutEntity({ title: "", snippet: "the team at Weaviate said", url: "https://tc.example/x" }, tokens));
  // A company's own blog post is about the company whether or not it repeats
  // its own name.
  assert.ok(isAboutEntity({ title: "Introducing named vectors", snippet: "", url: "https://weaviate.io/blog/x" }, tokens));
  // No tokens (unknown entity) → gate is open rather than blocking everything.
  assert.ok(isAboutEntity({ title: "anything", url: "https://x.example" }, []));
});

test("the gate is applied to the live Exa channel, not just available", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) =>
    url.includes("api.exa.ai/search")
      ? new Response(JSON.stringify({ results: [
          { title: "Weaviate ships named vectors", url: "https://a.com/good", publishedDate: "2026-07-01" },
          { title: "Unrelated sector roundup", url: "https://b.com/noise", publishedDate: "2026-07-02" },
        ] }), { status: 200 })
      : new Response(JSON.stringify({ results: [] }), { status: 200 });
  try {
    const r = await buildFeed({ EXA_API_KEY: "k" }, [{ name: "Weaviate" }]);
    assert.ok(r.items.some((i) => i.url.includes("good")));
    assert.ok(!r.items.some((i) => i.url.includes("noise")), "sector noise reached the feed");
  } finally {
    globalThis.fetch = real;
  }
});

test("a generic match name needs context, not just a name match", () => {
  const tokens = entityTokens("Lantern");
  const context = contextTokens(tokens, "vector database", "Lantern");

  // The exact false positives seen live: both name "Lantern", neither is the
  // vector-database company.
  const pharma = { title: "Lantern Pharma (LTRN) to Announce Earnings on Wednesday", snippet: "", url: "https://defenseworld.net/x" };
  const tvShow = { title: "'Lanterns' Trailer Reveals Sinestro and Its Manhunter Threat", snippet: "", url: "https://hollywoodreporter.com/x" };
  assert.equal(isAboutEntity(pharma, tokens, context), false);
  assert.equal(isAboutEntity(tvShow, tokens, context), false);

  // The real thing still gets through.
  const real = { title: "Lantern ships pgvector-compatible indexes", snippet: "the vector database for Postgres", url: "https://tc.example/x" };
  assert.ok(isAboutEntity(real, tokens, context));

  // Its own domain always counts, with or without context.
  assert.ok(isAboutEntity({ title: "Changelog", url: "https://lantern.dev/changelog" }, [...tokens, "lantern.dev"], context));

  // Without context we fall back to the name alone — correct for the searched
  // entity, where the user told us who they meant.
  assert.ok(isAboutEntity(pharma, tokens, []));
});

test("context tokens describe what an entity does and exclude filler", () => {
  const c = contextTokens(["weaviate"], "open-source vector database", "Weaviate Inc");
  assert.ok(c.includes("vector"));
  assert.ok(c.includes("database"));
  for (const junk of ["the", "and", "inc", "company"]) assert.ok(!c.includes(junk), `stop-word leaked: ${junk}`);
});

test("a missing or URL-shaped title becomes something readable", () => {
  // Seen live: Exa returned no title for a pinecone.io newsroom post, so the
  // row rendered as a raw URL.
  assert.equal(
    readableTitle("", "https://www.pinecone.io/newsroom/general-availability-of-pinecone-nexus/"),
    "General availability of pinecone nexus"
  );
  assert.equal(
    readableTitle("https://example.com/some-post", "https://example.com/some-post"),
    "Some post"
  );
  // A real title is left alone.
  assert.equal(readableTitle("Pinecone launches Nexus", "https://x.example/a"), "Pinecone launches Nexus");
  // Nothing usable in the path → fall back to the host, not an empty row.
  assert.equal(readableTitle("", "https://example.com/"), "example.com");
  assert.equal(readableTitle("", "not a url"), "");
});
