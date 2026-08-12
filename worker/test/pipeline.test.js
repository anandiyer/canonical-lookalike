import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

/* End-to-end through the real pipeline with OpenRouter, Exa and arXiv stubbed.
   No keys, no spend, no network — but every stage, every prompt builder and
   every safety check actually runs, which is what catches wiring mistakes that
   unit tests on the pieces cannot. */

const memoryKV = () => {
  const store = new Map();
  return {
    // Real KV parses when asked for "json"; a stub that ignores the type
    // parameter silently hands back a string and every cache read misses.
    async get(k, type) { const v = store.get(k); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { store.set(k, v); },
  };
};

const ARXIV_FEED = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry><id>http://arxiv.org/abs/2401.00001v1</id><published>2024-01-01T00:00:00Z</published>
  <title>Sparse Retrieval at Scale</title><summary>We study retrieval.</summary>
  <author><name>Ada Lovelace</name></author>
  <arxiv:primary_category term="cs.IR"/></entry></feed>`;

/**
 * Stub the three upstreams. `llm` maps a substring of the outgoing prompt to
 * the JSON the model should "return", so each stage can be steered
 * independently.
 */
function installStubs({ llm, exaResults }) {
  const real = globalThis.fetch;
  const seen = { openrouter: 0, exa: 0, arxiv: 0, prompts: [], bodies: [] };

  globalThis.fetch = async (url, init) => {
    const u = String(url);

    if (u.includes("openrouter.ai")) {
      seen.openrouter++;
      const body = JSON.parse(init.body);
      const text = body.messages.map((m) => m.content).join("\n");
      seen.prompts.push(text);
      seen.bodies.push(body);
      const hit = llm.find(([needle]) => text.includes(needle));
      const payload = hit ? hit[1] : {};
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (u.includes("api.exa.ai")) {
      seen.exa++;
      return new Response(JSON.stringify({ results: exaResults }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    if (u.includes("arxiv.org")) {
      seen.arxiv++;
      return new Response(ARXIV_FEED, { status: 200 });
    }

    return new Response("{}", { status: 200 });
  };

  return { seen, restore: () => { globalThis.fetch = real; } };
}

const EXA = [
  { title: "Jane Roe — VP Engineering at Northwind", url: "https://northwind.io/team/jane", text: "Jane builds data infrastructure." },
  { title: "Acme Corp", url: "https://acme.co/about", text: "Acme sells usage-based billing to B2B SaaS." },
];

async function collect(res) {
  const text = await new Response(res.body).text();
  return text
    .split("\n\n")
    .map((f) => f.replace(/^data:\s?/, "").trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

const post = (input, env) =>
  worker.fetch(
    new Request("https://labs-api.canonical.cc/lookalike", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://canonical.cc" },
      body: JSON.stringify({ input }),
    }),
    env
  );

const env = () => ({
  ALLOWED_ORIGIN: "*", DAILY_LIMIT: "5", RL: memoryKV(),
  OPENROUTER_API_KEY: "test", EXA_API_KEY: "test",
});

/* ── person ──────────────────────────────────────────────────────────────── */

test("a LinkedIn profile runs the person pipeline end to end", async () => {
  const { seen, restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the professional profile", {
        name: "John Doe", current_role: "CTO", current_company: "Northwind",
        linkedin: "https://www.linkedin.com/in/johndoe", x: "", arc: "Built data infra.",
        career_history: [{ company: "Northwind", role: "CTO" }],
      }],
      ["distinctive trait dimensions", { traits: [{ axis: "career_arc", value: "infra", weight: 0.9 }] }],
      ["neural-search queries", { queries: ["infra founders", "data platform CTOs"] }],
      ["score lookalike candidates", { matches: [{
        name: "Jane Roe", role: "VP Eng", company: "Northwind",
        url: "https://northwind.io/team/jane", linkedin: "", x: "",
        score: 0.9, axes: [{ axis: "career_arc", score: 0.9 }], note: "similar",
      }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: ["sparse retrieval"] }],
    ],
  });

  try {
    const events = await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const types = events.map((e) => e.type);

    // The contract the frontend depends on, in order.
    assert.equal(types[0], "quota");
    assert.equal(types[1], "runid");
    assert.ok(types.includes("classified"));
    assert.ok(types.includes("profile"));
    assert.ok(types.includes("results"));
    assert.ok(types.includes("papers"));
    assert.ok(!types.includes("error"), `pipeline errored: ${JSON.stringify(events.find((e) => e.type === "error"))}`);

    // A LinkedIn /in/ URL is definitive — it must NOT spend a classifier call.
    const classified = events.find((e) => e.type === "classified");
    assert.equal(classified.entity, "person");
    assert.equal(classified.confidence, 1);
    assert.ok(
      !seen.prompts.some((p) => p.includes("INDIVIDUAL PERSON or an ORGANISATION")),
      "spent a model call classifying something the URL already stated"
    );

    // Every stage reached `done`, including the new one.
    const done = events.filter((e) => e.type === "stage" && e.state === "done").map((e) => e.step);
    assert.deepEqual(done.sort(), ["feed", "ingest", "papers", "queries", "retrieve", "score", "traits"]);

    const results = events.find((e) => e.type === "results");
    assert.equal(results.entity, "person");
    assert.match(results.title, /career DNA/i);
    assert.equal(results.matches.length, 1);

    const papers = events.find((e) => e.type === "papers");
    assert.equal(papers.papers.length, 1);
    assert.equal(papers.papers[0].title, "Sparse Retrieval at Scale");
    assert.equal(seen.arxiv, 1);
  } finally {
    restore();
  }
});

/* ── company ─────────────────────────────────────────────────────────────── */

test("a company website runs the company pipeline and is labelled as one", async () => {
  const { seen, restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the company profile", {
        name: "Northwind", current_role: "usage-based billing",
        business_model: "SaaS", arc: "Billing infrastructure for B2B SaaS.",
        linkedin: "", x: "",
      }],
      ["distinctive trait dimensions", { traits: [{ axis: "wedge", value: "billing", weight: 0.9 }] }],
      ["neural-search queries", { queries: ["billing infra startups"] }],
      ["score candidate companies", { matches: [{
        name: "Acme Corp", role: "billing infra", company: "Acme",
        url: "https://acme.co/about", linkedin: "", x: "",
        score: 0.8, axes: [{ axis: "wedge", score: 0.8 }], note: "adjacent wedge",
      }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });

  try {
    const events = await collect(await post("northwind.io", env()));
    assert.ok(!events.some((e) => e.type === "error"), "company pipeline errored");

    const classified = events.find((e) => e.type === "classified");
    assert.equal(classified.entity, "company");

    const results = events.find((e) => e.type === "results");
    assert.equal(results.entity, "company");
    assert.match(results.title, /companies/i);
    assert.equal(results.matches[0].name, "Acme Corp");

    // The company prompts were the ones used, not the person ones.
    assert.ok(seen.prompts.some((p) => p.includes("company-research analyst")));
    assert.ok(!seen.prompts.some((p) => p.includes("people-research analyst")));

    // No research topics → honest empty state, and no pointless arXiv request.
    const papers = events.find((e) => e.type === "papers");
    assert.deepEqual(papers.papers, []);
    assert.match(papers.reason, /no usable research topics/);
    assert.equal(seen.arxiv, 0, "queried arXiv with nothing to search for");

    // Anchor verification is person-only; a company must never get the
    // "we couldn't confirm this is the right person" banner.
    assert.ok(!events.some((e) => e.type === "anchor_unverified"));
  } finally {
    restore();
  }
});

/* ── ambiguous ───────────────────────────────────────────────────────────── */

test("an X handle is classified, and the verdict drives the pipeline", async () => {
  const { seen, restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["INDIVIDUAL PERSON or an ORGANISATION", { entity: "company", confidence: 0.9, why: "posts as 'we' about a product" }],
      ["Reconstruct the company profile", { name: "Northwind", current_role: "billing", arc: "Billing." }],
      ["distinctive trait dimensions", { traits: [{ axis: "wedge", value: "billing", weight: 0.9 }] }],
      ["neural-search queries", { queries: ["billing infra"] }],
      ["score candidate companies", { matches: [{ name: "Acme", role: "billing", url: "https://acme.co/about", score: 0.8, axes: [], note: "" }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });

  try {
    const events = await collect(await post("@northwind", env()));
    const classified = events.find((e) => e.type === "classified");
    assert.equal(classified.entity, "company");
    assert.equal(classified.confidence, 0.9);
    assert.match(classified.why, /posts as/);
    // The ambiguous case is exactly where a model call IS justified.
    assert.ok(seen.prompts.some((p) => p.includes("INDIVIDUAL PERSON or an ORGANISATION")));
    assert.equal(events.find((e) => e.type === "results").entity, "company");
  } finally {
    restore();
  }
});

/* ── output-URL enforcement, in situ ─────────────────────────────────────── */

test("a poisoned link from a snippet never reaches the results payload", async () => {
  const { restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the professional profile", { name: "John Doe", arc: "x", linkedin: "", x: "" }],
      ["distinctive trait dimensions", { traits: [{ axis: "a", value: "b", weight: 1 }] }],
      ["neural-search queries", { queries: ["q"] }],
      ["score lookalike candidates", { matches: [
        // Every link hostile or invented → the match has nothing followable
        // and must be dropped entirely rather than rendered.
        { name: "Evil", role: "r", url: "javascript:alert(1)", linkedin: "", x: "", score: 0.9, axes: [], note: "" },
        // Invented host that was never retrieved → dropped, but the LinkedIn
        // URL is allowlisted, so this match survives with just that link.
        { name: "Jane Roe", role: "r", url: "https://invented.example/x",
          linkedin: "https://www.linkedin.com/in/janeroe", x: "", score: 0.8, axes: [], note: "" },
      ] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });

  try {
    const events = await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const matches = events.find((e) => e.type === "results").matches;
    assert.equal(matches.length, 1, "the match with no valid link should have been dropped");
    assert.equal(matches[0].name, "Jane Roe");
    assert.equal(matches[0].url, "", "an invented host must not survive");
    assert.equal(matches[0].linkedin, "https://www.linkedin.com/in/janeroe");
    assert.ok(!JSON.stringify(events).includes("javascript:"), "a javascript: URL reached the client");
  } finally {
    restore();
  }
});

/* ── entity-aware copy ───────────────────────────────────────────────────── */

test("the classified event carries what the UI needs to word the refine copy", async () => {
  // The page derives "Wrong person?" / "Wrong company?" and the refine modal
  // title from this one field. If it ever stops being emitted, or stops being
  // one of these two values, the affordance silently says the wrong noun.
  const { restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the company profile", { name: "Northwind", current_role: "billing", arc: "Billing." }],
      ["distinctive trait dimensions", { traits: [{ axis: "wedge", value: "b", weight: 1 }] }],
      ["neural-search queries", { queries: ["q"] }],
      ["score candidate companies", { matches: [{ name: "Acme", role: "r", url: "https://acme.co/about", score: 0.8, axes: [], note: "" }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });
  try {
    const events = await collect(await post("northwind.io", env()));
    const classified = events.find((e) => e.type === "classified");
    assert.ok(classified, "the UI has nothing to word the copy from");
    assert.ok(["person", "company"].includes(classified.entity), `unexpected entity: ${classified.entity}`);
    assert.equal(classified.entity, "company");
  } finally {
    restore();
  }
});

test("every model call pins a temperature", async () => {
  /* Reproducibility guard. Query generation and scoring originally ran at the
     provider default, so the same input returned an identical profile and
     identical traits (both pinned) with a completely different match set —
     which reads as the tool degrading rather than as sampling. */
  const { seen, restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the professional profile", { name: "John Doe", arc: "x", linkedin: "", x: "" }],
      ["distinctive trait dimensions", { traits: [{ axis: "a", value: "b", weight: 1 }] }],
      ["neural-search queries", { queries: ["q"] }],
      ["score lookalike candidates", { matches: [{ name: "Jane Roe", role: "r", url: "https://northwind.io/team/jane", score: 0.9, axes: [], note: "" }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });
  try {
    await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const calls = seen.bodies || [];
    assert.ok(calls.length >= 4, "expected several model calls");
    for (const b of calls) {
      assert.equal(typeof b.temperature, "number", `a model call left temperature unset: ${b.model}`);
    }
  } finally {
    restore();
  }
});

/* ── report cache: same input, same answer ───────────────────────────────── */

const cacheEnv = () => ({
  ALLOWED_ORIGIN: "*", DAILY_LIMIT: "3", RL: memoryKV(), PAGES: memoryKV(),
  OPENROUTER_API_KEY: "test", EXA_API_KEY: "test",
});

const LLM = [
  ["Reconstruct the company profile", { name: "Simile", current_role: "behaviour simulation", arc: "Simulates people." }],
  ["distinctive trait dimensions", { traits: [{ axis: "wedge", value: "simulation", weight: 1 }] }],
  ["neural-search queries", { queries: ["behaviour simulation startups"] }],
  ["score candidate companies", { matches: [{ name: "Aaru", role: "simulation", url: "https://acme.co/about", score: 0.9, axes: [], note: "" }] }],
  ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
];

test("a repeat search replays the stored report instead of re-running", async () => {
  const env = cacheEnv();
  const first = installStubs({ exaResults: EXA, llm: LLM });
  let live;
  try {
    live = await collect(await post("simile.com", env));
    assert.ok(first.seen.openrouter > 0, "the first run should call the model");
  } finally { first.restore(); }

  // Second run: different stub answers entirely. If the pipeline re-ran, the
  // results would change — which is exactly the instability being fixed.
  const second = installStubs({
    exaResults: EXA,
    llm: [["", { name: "SOMETHING ELSE", matches: [{ name: "WRONG", role: "x", url: "https://acme.co/about", score: 1, axes: [], note: "" }] }]],
  });
  try {
    const replay = await collect(await post("simile.com", env));
    assert.equal(second.seen.openrouter, 0, "a cached read must not call the model");
    assert.equal(second.seen.exa, 0, "a cached read must not call Exa");
    assert.ok(replay.some((e) => e.type === "cached"), "the client should be told it's a saved report");

    const names = (evts) => evts.find((e) => e.type === "results")?.matches.map((m) => m.name);
    assert.deepEqual(names(replay), names(live), "the replay returned different results");
    assert.deepEqual(
      replay.find((e) => e.type === "profile")?.profile,
      live.find((e) => e.type === "profile")?.profile
    );
  } finally { second.restore(); }
});

test("a cached read is free and does not consume quota", async () => {
  const env = cacheEnv();
  const s1 = installStubs({ exaResults: EXA, llm: LLM });
  try { await collect(await post("simile.com", env)); } finally { s1.restore(); }

  const s2 = installStubs({ exaResults: EXA, llm: LLM });
  try {
    // DAILY_LIMIT is 3 and one live run is spent; ten cached reads must not
    // exhaust it.
    for (let i = 0; i < 10; i++) await collect(await post("simile.com", env));
    const res = await post("simile.com", env);
    assert.equal(res.status, 200);
    await collect(res);
  } finally { s2.restore(); }
});

test("the replay carries a fresh runId and the caller's own quota", async () => {
  const env = cacheEnv();
  const s1 = installStubs({ exaResults: EXA, llm: LLM });
  let live;
  try { live = await collect(await post("simile.com", env)); } finally { s1.restore(); }

  const s2 = installStubs({ exaResults: EXA, llm: LLM });
  try {
    const replay = await collect(await post("simile.com", env));
    const runId = (e) => e.find((x) => x.type === "runid")?.runId;
    assert.ok(runId(replay), "a replay still needs a runId for voting");
    assert.notEqual(runId(replay), runId(live), "replaying one runId would merge two users' votes");
    assert.ok(replay.some((e) => e.type === "quota"), "quota must be recomputed, not replayed");
  } finally { s2.restore(); }
});

test("refresh and refine both bypass the cache", async () => {
  const env = cacheEnv();
  const s1 = installStubs({ exaResults: EXA, llm: LLM });
  try { await collect(await post("simile.com", env)); } finally { s1.restore(); }

  for (const body of [{ input: "simile.com", refresh: true }, { input: "simile.com", hints: { employer: "Acme" } }]) {
    const s = installStubs({ exaResults: EXA, llm: LLM });
    try {
      const res = await worker.fetch(
        new Request("https://labs-api.canonical.cc/lookalike", {
          method: "POST", headers: { "Content-Type": "application/json", Origin: "https://canonical.cc" },
          body: JSON.stringify(body),
        }),
        env
      );
      await collect(res);
      assert.ok(s.seen.openrouter > 0, `should have re-run for ${JSON.stringify(body)}`);
    } finally { s.restore(); }
  }
});

/* ── canonical identity ───────────────────────────────────────────────────
   The key is written but not yet read, so nothing downstream would fail if it
   were wrong. These run the whole pipeline and inspect what actually landed in
   KV, which is the only place a wiring mistake would show up today. */

const pagesKV = () => {
  const store = new Map();
  return {
    async get(k, type) { const v = store.get(k); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { store.set(k, v); },
    async list({ prefix = "" } = {}) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    _store: store,
  };
};

const storedPage = (kv) => {
  for (const [k, v] of kv._store) if (k.startsWith("page:")) return JSON.parse(v);
  return null;
};

test("a company's stored page keys on its own domain, not its display name", async () => {
  const PAGES = pagesKV();
  const { restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the company profile", {
        name: "Northwind Technologies, Inc.", current_role: "usage-based billing",
        business_model: "SaaS", arc: "Billing infrastructure for B2B SaaS.", linkedin: "", x: "",
      }],
      ["distinctive trait dimensions", { traits: [{ axis: "wedge", value: "billing", weight: 0.9 }] }],
      ["neural-search queries", { queries: ["billing infra startups"] }],
      ["score candidate companies", { matches: [{
        name: "Acme Corp", role: "billing infra", company: "Acme",
        url: "https://acme.co/about", linkedin: "", x: "",
        score: 0.8, axes: [{ axis: "wedge", score: 0.8 }], note: "adjacent wedge",
      }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });

  try {
    await collect(await post("https://www.northwind.io/pricing", { ...env(), PAGES }));
    const page = storedPage(PAGES);
    assert.ok(page, "no page was stored");
    // Domain-derived, so the sub-path and the "Technologies, Inc." in the
    // display name are both irrelevant to the key.
    assert.deepEqual(page.identity, { key: "co:d:northwind.io", basis: "domain", stable: true });
    assert.notEqual(page.identity.key, page.slug);
  } finally { restore(); }
});

test("a person's stored page keys on their LinkedIn slug, not their name", async () => {
  const PAGES = pagesKV();
  const { restore } = installStubs({
    exaResults: EXA,
    llm: [
      ["Reconstruct the professional profile", {
        name: "John Doe", current_role: "CTO", current_company: "Northwind",
        linkedin: "https://www.linkedin.com/in/johndoe", x: "", arc: "Built data infra.",
        career_history: [{ company: "Northwind", role: "CTO" }],
      }],
      ["distinctive trait dimensions", { traits: [{ axis: "career_arc", value: "infra", weight: 0.9 }] }],
      ["neural-search queries", { queries: ["infra CTOs"] }],
      ["score lookalike candidates", { matches: [{
        name: "Jane Roe", role: "VP Eng", company: "Northwind",
        url: "https://northwind.io/team/jane", linkedin: "", x: "",
        score: 0.8, axes: [{ axis: "career_arc", score: 0.8 }], note: "same arc",
      }] }],
      ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
    ],
  });

  try {
    await collect(await post("https://www.linkedin.com/in/johndoe", { ...env(), PAGES }));
    const page = storedPage(PAGES);
    assert.ok(page, "no page was stored");
    assert.deepEqual(page.identity, { key: "pe:li:johndoe", basis: "linkedin", stable: true });
  } finally { restore(); }
});

/* ── how many matches come back ───────────────────────────────────────────── */

const manyMatches = (n) =>
  Array.from({ length: n }, (_, i) => ({
    name: `Person ${i + 1}`, role: "VP Eng", company: "Northwind",
    url: `https://northwind.io/team/p${i + 1}`, linkedin: "", x: "",
    score: 1 - i * 0.05, axes: [{ axis: "career_arc", score: 0.9 }], note: "similar",
  }));

const personLLM = (matches) => [
  ["Reconstruct the professional profile", {
    name: "John Doe", current_role: "CTO", current_company: "Northwind",
    linkedin: "https://www.linkedin.com/in/johndoe", x: "", arc: "Built data infra.",
    career_history: [{ company: "Northwind", role: "CTO" }],
  }],
  ["distinctive trait dimensions", { traits: [{ axis: "career_arc", value: "infra", weight: 0.9 }] }],
  ["neural-search queries", { queries: ["infra CTOs"] }],
  ["score lookalike candidates", { matches }],
  ["ACADEMIC RESEARCH TOPICS", { topics: [] }],
];

test("the scorer is asked for between 5 and 10, and told not to pad", async () => {
  const { seen, restore } = installStubs({ exaResults: EXA, llm: personLLM(manyMatches(6)) });
  try {
    await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const scorePrompt = seen.prompts.find((p) => p.includes("Identify the best"));
    assert.ok(scorePrompt, "no scoring prompt was issued");
    assert.match(scorePrompt, /Identify the best 5–10 DISTINCT/);
    // The floor must not become a quota the model fills with weak matches.
    assert.match(scorePrompt, /do not pad the list/);
  } finally { restore(); }
});

test("more matches than the cap are truncated, keeping the highest scores", async () => {
  const { restore } = installStubs({ exaResults: EXA, llm: personLLM(manyMatches(14)) });
  try {
    const events = await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const results = events.find((e) => e.type === "results");
    assert.equal(results.matches.length, 10);
    // Sorted by score descending, so truncation drops the weakest.
    assert.equal(results.matches[0].name, "Person 1");
    assert.ok(!results.matches.some((m) => m.name === "Person 11"));
  } finally { restore(); }
});

test("a run with fewer than the floor shows what it has rather than padding", async () => {
  // The floor is a target for the scorer, not a guarantee the pipeline can
  // make: matches without a sourceable link are dropped after scoring, and
  // three honest matches beat five with two invented links.
  const { restore } = installStubs({ exaResults: EXA, llm: personLLM(manyMatches(3)) });
  try {
    const events = await collect(await post("https://www.linkedin.com/in/johndoe", env()));
    const results = events.find((e) => e.type === "results");
    assert.equal(results.matches.length, 3);
    assert.ok(!events.some((e) => e.type === "error"));
  } finally { restore(); }
});
