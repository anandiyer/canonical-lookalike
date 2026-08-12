/* Canonical entity keys.
 *
 * A page's identity today is slugify(profile.name) — a model-written display
 * string. That is fine for a URL, where a wrong guess costs one page. It is not
 * enough to key a similarity graph on, because a display string fails in both
 * directions at once:
 *
 *   fragments — "Uber" / "Uber Technologies" / "Uber Technologies, Inc." become
 *               three nodes, and the edges that should have accumulated on one
 *               entity are split three ways.
 *   collides  — Apollo.io and Apollo GraphQL become one node, and every
 *               neighbourhood that touches it inherits both businesses.
 *
 * So each entity also gets a key derived from something the world agrees on: a
 * registrable domain, or a profile slug on a platform that enforces uniqueness.
 *
 * Nothing reads these yet. They are written onto the stored page now so that
 * when the graph is built there is already a keyed corpus to build it from,
 * rather than a backfill that has to re-derive identity from prose.
 */

/** djb2 — short, stable, non-cryptographic. Shared with worker.js, which uses
    it for cache and vote keys; identical output there and here on purpose. */
export function hashKey(s) {
  let h = 5381;
  const str = String(s || "");
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/* Second-level labels that are registry structure rather than a name: the "co"
   in bbc.co.uk. Detected by rule instead of enumerated as a suffix list,
   because the list form needs every ccTLD's conventions to be present and
   silently mis-keys the ones that aren't. The rule — a generic label directly
   under a two-letter ccTLD — covers the same ground and degrades honestly. */
const GENERIC_SLD = new Set([
  "com", "net", "org", "edu", "gov", "mil", "int", "biz", "info",
  "ac", "co", "or", "ne", "go", "govt", "gen", "ind", "firm", "nom", "web",
]);

/* Hosts where the *subdomain* is the tenant, so the registrable domain belongs
   to the platform and not to whoever is being profiled. Without these,
   acme.myshopify.com and every other Shopify store collapse into one node —
   the exact collision this module exists to prevent. These are real public
   suffixes; they need enumerating because no rule distinguishes them from an
   ordinary company domain. */
const PLATFORM_SUFFIXES = new Set([
  "github.io", "gitlab.io", "pages.dev", "workers.dev", "vercel.app",
  "netlify.app", "netlify.com", "herokuapp.com", "myshopify.com", "wixsite.com",
  "squarespace.com", "webflow.io", "framer.website", "carrd.co", "notion.site",
  "substack.com", "wordpress.com", "blogspot.com", "medium.com", "bubbleapps.io",
  "glitch.me", "replit.app", "fly.dev", "onrender.com", "surge.sh",
]);

/* Directories, social networks and data vendors. A company's page on one of
   these identifies it, but the domain is not *its* domain — keying on it would
   merge every company that has a Crunchbase profile into one node. */
const NON_IDENTIFYING_HOSTS = new Set([
  "linkedin.com", "x.com", "twitter.com", "facebook.com", "instagram.com",
  "youtube.com", "tiktok.com", "threads.net", "bsky.app", "mastodon.social",
  "github.com", "gitlab.com", "crunchbase.com", "pitchbook.com", "tracxn.com",
  "owler.com", "zoominfo.com", "g2.com", "capterra.com",
  "glassdoor.com", "indeed.com", "wellfound.com", "angel.co", "producthunt.com",
  "bloomberg.com", "reuters.com", "forbes.com", "techcrunch.com", "wikipedia.org",
  "medium.com", "substack.com", "notion.site", "about.me", "linktr.ee",
]);

/** Bare, lowercased host with any trailing dot and leading www. removed. */
function hostOf(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    return u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * The registrable domain — the part someone can actually own.
 *
 *   stripe.com            → stripe.com
 *   www.stripe.com        → stripe.com
 *   careers.stripe.com    → stripe.com
 *   bbc.co.uk             → bbc.co.uk
 *   news.bbc.co.uk        → bbc.co.uk
 *   acme.myshopify.com    → acme.myshopify.com   (platform tenant)
 *
 * Returns "" for anything unparseable or for a bare IP, which is never an
 * entity identity.
 */
export function registrableDomain(input) {
  const host = hostOf(input);
  if (!host || !host.includes(".")) return "";
  // An IP address identifies a server, not a company.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "";

  const parts = host.split(".");

  // Platform tenants keep one label more than the platform's own domain.
  for (let i = 1; i < parts.length - 1; i++) {
    if (PLATFORM_SUFFIXES.has(parts.slice(i).join("."))) {
      return parts.slice(i - 1).join(".");
    }
  }

  // "bbc.co.uk": a generic label sitting directly under a two-letter ccTLD is
  // registry structure, so the owned name is one label further left.
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  if (parts.length >= 3 && tld.length === 2 && GENERIC_SLD.has(sld)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/** Is this domain one that identifies its owner, rather than a platform it
    merely has a profile on? */
export function isIdentifyingDomain(input) {
  const domain = registrableDomain(input);
  if (!domain) return false;
  if (NON_IDENTIFYING_HOSTS.has(domain)) return false;
  // A platform tenant (acme.myshopify.com) identifies acme, so it stays.
  return true;
}

/** linkedin.com/in/<slug> → the slug, or "". Tolerates locale prefixes
    (/uk/in/…), trailing segments (/in/jane/detail/…) and query strings. */
export function linkedinSlug(input, want) {
  const s = String(input || "");
  if (!/(^|\.)linkedin\.com/i.test(hostOf(s)) && !/linkedin\.com/i.test(s)) return "";
  const seg = want === "company" ? "(?:company|school|showcase)" : "in";
  const m = s.match(new RegExp(`linkedin\\.com/(?:[a-z]{2}/)?${seg}/([^/?#]+)`, "i"));
  if (!m) return "";
  try {
    return decodeURIComponent(m[1]).toLowerCase().replace(/\/$/, "").slice(0, 100);
  } catch {
    return m[1].toLowerCase().slice(0, 100);
  }
}

/** x.com/<handle> or twitter.com/<handle> → the handle, or "". Reserved
    non-profile paths are rejected so x.com/home never becomes an identity. */
const X_RESERVED = new Set([
  "home", "explore", "search", "notifications", "messages", "settings", "i",
  "intent", "share", "compose", "login", "signup", "about", "tos", "privacy", "hashtag",
]);
export function xHandle(input) {
  const s = String(input || "");
  const m = s.match(/(?:^|\/\/|\.)((?:x|twitter)\.com)\/([^/?#]+)/i);
  const raw = m ? m[2] : /^@[A-Za-z0-9_]{1,15}$/.test(s.trim()) ? s.trim().slice(1) : "";
  const handle = String(raw || "").toLowerCase();
  if (!handle || X_RESERVED.has(handle)) return "";
  return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : "";
}

/* Legal-form suffixes only. Deliberately does NOT strip descriptive words like
   "Technologies" or "Labs": those distinguish real, different companies, and
   the cost of over-merging here is a poisoned node rather than a duplicate. */
const LEGAL_FORMS = /\b(inc|llc|ltd|limited|corp|corporation|company|co|gmbh|ag|sa|sas|bv|nv|plc|pty|pte|oy|ab|as|aps|srl|spa|kk|kft|doo|sarl|holdings?|group)\b/g;

/** Normalised name, for the last-resort key only. */
export function normalizeName(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[.,'’&]/g, " ")
    .replace(LEGAL_FORMS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Derive the canonical key for one entity.
 *
 * Basis is tried in order of how much the world agrees on it, NOT in the order
 * the caller happened to supply the URLs:
 *
 *   company   own domain → LinkedIn company slug → X handle → name
 *   person    LinkedIn profile slug → X handle → name + employer
 *
 * @param {object}   arg
 * @param {string}   arg.kind    "company" | "person"
 * @param {string[]} arg.urls    every URL known for this entity, any order
 * @param {string}   arg.name    display name, for the fallback
 * @param {string}   arg.employer disambiguates a person's fallback key
 *
 * @returns {{key: string, basis: string, stable: boolean}}
 *   `stable: false` marks a key derived from a name. Those must never be merged
 *   with each other or treated as evidence that two entities are the same —
 *   there is no evidence, only a matching string.
 */
export function canonicalKey({ kind, urls = [], name = "", employer = "" } = {}) {
  const isCompany = kind === "company";
  const prefix = isCompany ? "co" : "pe";
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(String);

  if (isCompany) {
    for (const u of list) {
      if (isIdentifyingDomain(u)) {
        return { key: `co:d:${registrableDomain(u)}`, basis: "domain", stable: true };
      }
    }
    for (const u of list) {
      const slug = linkedinSlug(u, "company");
      if (slug) return { key: `co:li:${slug}`, basis: "linkedin", stable: true };
    }
  } else {
    for (const u of list) {
      const slug = linkedinSlug(u, "person");
      if (slug) return { key: `pe:li:${slug}`, basis: "linkedin", stable: true };
    }
  }

  for (const u of list) {
    const handle = xHandle(u);
    if (handle) return { key: `${prefix}:x:${handle}`, basis: "x", stable: true };
  }

  const norm = normalizeName(name);
  if (!norm) return { key: "", basis: "none", stable: false };

  // A person's name alone is not an identity; pairing it with the employer at
  // least narrows it. Still unstable — see the note on the return type.
  const seed = isCompany ? norm : `${norm}|${normalizeName(employer)}`;
  return { key: `${prefix}:n:${hashKey(seed)}`, basis: "name", stable: false };
}
