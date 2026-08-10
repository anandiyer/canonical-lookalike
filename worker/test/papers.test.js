import { test } from "node:test";
import assert from "node:assert/strict";
import { buildArxivQuery, parseArxivFeed, searchArxiv } from "../src/papers.js";

/* A real-shaped arXiv Atom response, including the things that actually break
   naive parsers: XML entities in a title, a CDATA summary, multiple authors,
   an http (not https) id, and a trailing entry with no title. */
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <published>2024-01-01T10:00:00Z</published>
    <title>Retrieval &amp; Ranking for
      Grounded Generation</title>
    <summary><![CDATA[We study retrieval augmented generation at scale.]]></summary>
    <author><name>Ada Lovelace</name></author>
    <author><name>Alan Turing</name></author>
    <arxiv:primary_category term="cs.IR" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
  <entry>
    <id>https://arxiv.org/abs/2402.00002v2</id>
    <published>2024-02-15T09:00:00Z</published>
    <title>Sparse Attention</title>
    <summary>Long-context attention with &lt;1% of the FLOPs.</summary>
    <author><name>Grace Hopper</name></author>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2403.00003v1</id>
    <summary>An entry with no title at all.</summary>
  </entry>
</feed>`;

test("parses a real-shaped feed", () => {
  const papers = parseArxivFeed(FEED);
  assert.equal(papers.length, 2, "the untitled entry must be skipped, not half-built");

  const [first, second] = papers;
  assert.equal(first.title, "Retrieval & Ranking for Grounded Generation");
  assert.equal(first.url, "https://arxiv.org/abs/2401.00001v1", "http ids must be upgraded to https");
  assert.deepEqual(first.authors, ["Ada Lovelace", "Alan Turing"]);
  assert.equal(first.authorCount, 2);
  assert.equal(first.published, "2024-01-01");
  assert.equal(first.year, "2024");
  assert.equal(first.category, "cs.IR", "primary_category must win over the plain category");
  assert.match(first.summary, /retrieval augmented generation/);

  assert.equal(second.title, "Sparse Attention");
  assert.match(second.summary, /<1% of the FLOPs/, "entities must be decoded exactly once");
});

test("survives junk without throwing", () => {
  for (const junk of ["", null, undefined, "<feed></feed>", "not xml at all", "<entry></entry>"]) {
    assert.deepEqual(parseArxivFeed(junk), [], `threw or produced output on: ${junk}`);
  }
});

test("query terms are quoted, capped and stripped of grammar characters", () => {
  const q = buildArxivQuery(["retrieval augmented generation", "vector databases"]);
  assert.equal(q, '(ti:"retrieval augmented generation" OR abs:"retrieval augmented generation") OR (ti:"vector databases" OR abs:"vector databases")');

  // Characters with meaning in the arXiv grammar are removed, not escaped —
  // there is no escape syntax, so an unstripped quote breaks the whole query.
  assert.match(buildArxivQuery(['a "quoted" (term)']), /^\(ti:"a quoted term"/);

  // Junk and over-short terms are dropped; nothing usable → null, which is
  // what makes the honest empty state reachable.
  assert.equal(buildArxivQuery([]), null);
  assert.equal(buildArxivQuery(["ai", "", null]), null);
  assert.equal(buildArxivQuery(["x".repeat(200)]), null);

  const capped = buildArxivQuery(["one one", "two two", "three three", "four four", "five five"]);
  assert.equal(capped.split(" OR (").length, 4, "term list must be capped");
});

test("no usable topics means an honest empty result, not a request", async () => {
  const real = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response("", { status: 200 }); };
  try {
    const r = await searchArxiv([]);
    assert.deepEqual(r.papers, []);
    assert.equal(r.query, null);
    assert.match(r.reason, /no usable research topics/);
    assert.equal(called, false, "should not have hit the network with nothing to search");
  } finally {
    globalThis.fetch = real;
  }
});

test("an arXiv outage degrades to empty, never to an error", async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error("network down"); };
    const down = await searchArxiv(["sparse attention"]);
    assert.deepEqual(down.papers, []);
    assert.match(down.reason, /unreachable/);

    globalThis.fetch = async () => new Response("nope", { status: 503 });
    const bad = await searchArxiv(["sparse attention"]);
    assert.deepEqual(bad.papers, []);
    assert.match(bad.reason, /503/);
  } finally {
    globalThis.fetch = real;
  }
});

test("a successful search returns parsed papers and no reason", async () => {
  const real = globalThis.fetch;
  let requested = "";
  globalThis.fetch = async (url) => {
    requested = String(url);
    return new Response(FEED, { status: 200 });
  };
  try {
    const r = await searchArxiv(["retrieval augmented generation"], { limit: 3 });
    assert.equal(r.papers.length, 2);
    assert.equal(r.reason, null, "a successful search must not carry an empty-state reason");
    assert.match(requested, /export\.arxiv\.org/);
    assert.match(requested, /max_results=3/);
    assert.match(requested, /sortBy=relevance/);
  } finally {
    globalThis.fetch = real;
  }
});

test("a search that matches nothing says so", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("<feed></feed>", { status: 200 });
  try {
    const r = await searchArxiv(["a topic nobody studies"]);
    assert.deepEqual(r.papers, []);
    assert.match(r.reason, /no arXiv papers matched/);
  } finally {
    globalThis.fetch = real;
  }
});
