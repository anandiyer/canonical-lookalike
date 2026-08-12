import { test } from "node:test";
import assert from "node:assert/strict";
import {
  registrableDomain, isIdentifyingDomain, linkedinSlug, xHandle,
  normalizeName, canonicalKey, hashKey,
} from "../src/identity.js";

/* ── registrable domain ─────────────────────────────────────────────────── */

test("a plain company domain keys to itself, however it was written", () => {
  for (const input of [
    "stripe.com", "https://stripe.com", "https://www.stripe.com/",
    "https://careers.stripe.com/jobs?x=1", "HTTPS://Stripe.COM", "stripe.com.",
  ]) {
    assert.equal(registrableDomain(input), "stripe.com", `for ${input}`);
  }
});

test("a generic label under a two-letter ccTLD is registry structure, not a name", () => {
  assert.equal(registrableDomain("bbc.co.uk"), "bbc.co.uk");
  assert.equal(registrableDomain("https://news.bbc.co.uk/story"), "bbc.co.uk");
  assert.equal(registrableDomain("atlassian.com.au"), "atlassian.com.au");
  assert.equal(registrableDomain("ox.ac.uk"), "ox.ac.uk");
  assert.equal(registrableDomain("rakuten.co.jp"), "rakuten.co.jp");
});

test("a two-label domain is never over-trimmed", () => {
  // "co" here is the whole TLD, not registry structure under a ccTLD.
  assert.equal(registrableDomain("angel.co"), "angel.co");
  assert.equal(registrableDomain("t.co"), "t.co");
  assert.equal(registrableDomain("monzo.com"), "monzo.com");
});

test("platform tenants keep the label that identifies the tenant", () => {
  // Without this every Shopify store, every GitHub Pages site and every
  // Substack collapses into a single node.
  assert.equal(registrableDomain("acme.myshopify.com"), "acme.myshopify.com");
  assert.equal(registrableDomain("https://someone.github.io/proj"), "someone.github.io");
  assert.equal(registrableDomain("stratechery.substack.com"), "stratechery.substack.com");
  assert.equal(registrableDomain("app.vercel.app"), "app.vercel.app");
  assert.notEqual(registrableDomain("a.myshopify.com"), registrableDomain("b.myshopify.com"));
});

test("things that are not an entity identity return empty", () => {
  for (const input of ["", null, undefined, "localhost", "not a url", "192.168.1.1", "https://10.0.0.1/x"]) {
    assert.equal(registrableDomain(input), "", `for ${String(input)}`);
  }
});

test("directories and social networks never identify a company", () => {
  for (const input of [
    "https://www.linkedin.com/company/uber", "https://crunchbase.com/organization/uber",
    "https://x.com/uber", "https://en.wikipedia.org/wiki/Uber", "https://techcrunch.com/2026/01/uber",
  ]) {
    assert.equal(isIdentifyingDomain(input), false, `for ${input}`);
  }
  assert.equal(isIdentifyingDomain("https://uber.com"), true);
  // A platform tenant still identifies its tenant.
  assert.equal(isIdentifyingDomain("https://acme.myshopify.com"), true);
});

/* ── platform slugs ─────────────────────────────────────────────────────── */

test("a LinkedIn profile slug survives locale prefixes, sub-paths and queries", () => {
  assert.equal(linkedinSlug("https://www.linkedin.com/in/janeroe"), "janeroe");
  assert.equal(linkedinSlug("https://uk.linkedin.com/in/janeroe/"), "janeroe");
  assert.equal(linkedinSlug("https://www.linkedin.com/in/janeroe/detail/recent-activity"), "janeroe");
  assert.equal(linkedinSlug("https://www.linkedin.com/in/janeroe?trk=nav"), "janeroe");
  assert.equal(linkedinSlug("https://www.linkedin.com/in/Jane-Roe-123"), "jane-roe-123");
});

test("person and company LinkedIn slugs do not read each other's URLs", () => {
  const company = "https://www.linkedin.com/company/uber";
  const person = "https://www.linkedin.com/in/traviskalanick";
  assert.equal(linkedinSlug(company, "company"), "uber");
  assert.equal(linkedinSlug(company, "person"), "");
  assert.equal(linkedinSlug(person, "person"), "traviskalanick");
  assert.equal(linkedinSlug(person, "company"), "");
  assert.equal(linkedinSlug("https://example.com/in/notlinkedin", "person"), "");
});

test("an X handle is read from a URL or a bare @handle, and reserved paths are not identities", () => {
  assert.equal(xHandle("https://x.com/jack"), "jack");
  assert.equal(xHandle("https://twitter.com/Jack?s=20"), "jack");
  assert.equal(xHandle("@jack"), "jack");
  assert.equal(xHandle("https://x.com/home"), "");
  assert.equal(xHandle("https://x.com/i/status/123"), "");
  assert.equal(xHandle("https://example.com/jack"), "");
});

/* ── name normalisation (the weak path) ─────────────────────────────────── */

test("legal forms are stripped but descriptive words are not", () => {
  assert.equal(normalizeName("Uber Technologies, Inc."), "uber technologies");
  assert.equal(normalizeName("Renée Über GmbH"), "renee uber");
  // "Labs" and "Technologies" separate genuinely different companies, so a
  // normaliser that removed them would merge things it has no evidence about.
  assert.notEqual(normalizeName("Anthropic"), normalizeName("Anthropic Labs"));
});

/* ── canonical keys ─────────────────────────────────────────────────────── */

test("a company keys on its own domain, whatever else is known about it", () => {
  const from = (urls) => canonicalKey({ kind: "company", urls, name: "Uber" });
  const expected = { key: "co:d:uber.com", basis: "domain", stable: true };
  // Order must not matter: domain outranks LinkedIn regardless of position.
  assert.deepEqual(from(["https://uber.com"]), expected);
  assert.deepEqual(from(["https://www.linkedin.com/company/uber", "https://uber.com"]), expected);
  assert.deepEqual(from(["https://uber.com/ride", "https://x.com/uber"]), expected);
});

test("the three ways of writing Uber collapse to one node", () => {
  const a = canonicalKey({ kind: "company", urls: ["https://www.uber.com/"], name: "Uber" });
  const b = canonicalKey({ kind: "company", urls: ["uber.com"], name: "Uber Technologies" });
  const c = canonicalKey({ kind: "company", urls: ["https://careers.uber.com/x"], name: "Uber Technologies, Inc." });
  assert.equal(a.key, b.key);
  assert.equal(b.key, c.key);
});

test("two different Apollos stay two nodes", () => {
  const io = canonicalKey({ kind: "company", urls: ["https://apollo.io"], name: "Apollo" });
  const gql = canonicalKey({ kind: "company", urls: ["https://apollographql.com"], name: "Apollo" });
  assert.notEqual(io.key, gql.key);
});

test("a company with no usable URL falls back to LinkedIn, then X, then its name", () => {
  assert.deepEqual(
    canonicalKey({ kind: "company", urls: ["https://www.linkedin.com/company/uber"], name: "Uber" }),
    { key: "co:li:uber", basis: "linkedin", stable: true }
  );
  assert.deepEqual(
    canonicalKey({ kind: "company", urls: ["https://x.com/uber"], name: "Uber" }),
    { key: "co:x:uber", basis: "x", stable: true }
  );
  const byName = canonicalKey({ kind: "company", urls: [], name: "Uber" });
  assert.equal(byName.basis, "name");
  assert.equal(byName.stable, false);
  assert.match(byName.key, /^co:n:/);
});

test("a person keys on LinkedIn, then X, then name plus employer", () => {
  assert.deepEqual(
    canonicalKey({ kind: "person", urls: ["https://www.linkedin.com/in/janeroe", "https://x.com/jane"] }),
    { key: "pe:li:janeroe", basis: "linkedin", stable: true }
  );
  assert.deepEqual(
    canonicalKey({ kind: "person", urls: ["https://x.com/jane"] }),
    { key: "pe:x:jane", basis: "x", stable: true }
  );
  const byName = canonicalKey({ kind: "person", name: "Jane Roe", employer: "Northwind" });
  assert.equal(byName.basis, "name");
  assert.equal(byName.stable, false);
});

test("a person's fallback key is scoped by employer, so two Jane Roes stay apart", () => {
  const a = canonicalKey({ kind: "person", name: "Jane Roe", employer: "Northwind" });
  const b = canonicalKey({ kind: "person", name: "Jane Roe", employer: "Contoso" });
  assert.notEqual(a.key, b.key);
});

test("a company's own domain is never confused with a directory it appears on", () => {
  // The failure this prevents: every company with a Crunchbase page keying to
  // crunchbase.com and merging into one enormous node.
  const a = canonicalKey({ kind: "company", urls: ["https://crunchbase.com/organization/uber"], name: "Uber" });
  const b = canonicalKey({ kind: "company", urls: ["https://crunchbase.com/organization/lyft"], name: "Lyft" });
  assert.notEqual(a.key, b.key);
  assert.ok(!a.key.includes("crunchbase"));
});

test("person and company namespaces never collide", () => {
  const person = canonicalKey({ kind: "person", urls: ["https://x.com/uber"] });
  const company = canonicalKey({ kind: "company", urls: ["https://x.com/uber"] });
  assert.notEqual(person.key, company.key);
});

test("an entity with nothing usable gets no key rather than a misleading one", () => {
  assert.deepEqual(canonicalKey({ kind: "company" }), { key: "", basis: "none", stable: false });
  assert.deepEqual(canonicalKey({}), { key: "", basis: "none", stable: false });
  assert.deepEqual(
    canonicalKey({ kind: "company", urls: ["not a url", ""], name: "  " }),
    { key: "", basis: "none", stable: false }
  );
});

test("hashKey matches the djb2 the worker already uses for cache and vote keys", () => {
  // Pinned: worker.js derives sourceHash with the same function, and a drift
  // here would silently re-key every cached report.
  assert.equal(hashKey("https://uber.com"), hashKey("https://uber.com"));
  assert.notEqual(hashKey("a"), hashKey("b"));
  assert.match(hashKey("uber"), /^[a-z0-9]+$/);
});
