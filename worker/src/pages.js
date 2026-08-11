/* Entity pages — the SEO surface.
 *
 * Every successfully-resolved entity gets a durable URL:
 *   /labs/lookalike/people/<slug>
 *   /labs/lookalike/companies/<slug>
 *
 * These are served by a Worker route sitting in front of GitHub Pages, rendered
 * server-side from KV so a crawler sees the content in the HTML rather than
 * assembled by JavaScript it won't run.
 *
 * TWO RULES THIS FILE EXISTS TO ENFORCE
 *
 * 1. SERVING IS FREE. A page render is a KV read and nothing else — no model
 *    call, no Exa call, no quota. Crawlers will hit these thousands of times and
 *    must never cost money. Regeneration happens only on a real user run.
 *
 * 2. NEVER BREAK THE LAB. This route sits over a page that currently cannot
 *    fail. Anything unexpected — an unknown path, a KV miss, a thrown error —
 *    falls through to the origin. The worst outcome of a bug here must be "the
 *    normal lab page loaded", never a 500.
 */

/* Everything interpolated below is model-derived or user-derived, and this file
   builds raw HTML rather than using the DOM, so escaping is not optional. */
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

const KINDS = { person: "people", company: "companies" };
const KIND_BY_PATH = { people: "person", companies: "company" };
const BASE = "/labs/lookalike";
const SITE = "https://www.canonical.cc";

/* ── the site shell ─────────────────────────────────────────────────────────
   Entity pages must be visually indistinguishable from the lab itself.

   The obvious approach — inline a copy of the header and footer — recreates the
   drift problem the shared {% include %} exists to prevent: the chrome changes
   on canonical.cc and this one lab silently keeps the old one. The Worker can't
   run Liquid, so it can't use the includes directly.

   So it takes the RENDERED chrome from the live lab page and caches it. One
   origin fetch per hour, not per request: a crawler hitting a thousand entity
   pages still costs one. If the fetch fails we serve the last good shell, and
   if there has never been one we render bare rather than 500 — the report is
   the point, the chrome is dressing. */
const SHELL_KEY = "shell:v1";
const SHELL_TTL_MS = 60 * 60 * 1000;
const LAB_URL = `${SITE}${BASE}/`;

const between = (html, re) => (html.match(re) || [])[0] || "";

/* Make every relative URL absolute against the lab page.
   The lab declares its own assets relatively — `href="style.css?v=…"` — which
   resolves to /labs/lookalike/style.css there and to
   /labs/lookalike/companies/style.css here. That 404s, and the page renders
   with the site chrome but none of the lab's own styling. */
export function absolutize(html, base = LAB_URL) {
  return String(html).replace(
    /\b(href|src)="([^"]*)"/gi,
    (m, attr, url) =>
      /^(https?:|\/\/|\/|#|mailto:|data:|tel:)/i.test(url) || !url
        ? m
        : `${attr}="${new URL(url, base).toString()}"`
  );
}

/* Cloudflare Rocket Loader rewrites <script> to type="<token>-text/javascript"
   so it can defer execution. Copied verbatim onto a Worker-rendered page that
   Rocket Loader may not process, the script would simply never run. */
const stripRocketLoader = (html) =>
  html.replace(/\stype="[a-f0-9]{16,}-text\/javascript"/gi, "");

/** The mobile menu, if the lab's own toggle can't be recovered. */
const FALLBACK_NAV = `<script>
(function () {
  var t = document.getElementById("navToggle"), m = document.getElementById("nav-mobile");
  if (!t || !m) return;
  t.addEventListener("click", function () {
    var open = m.hasAttribute("hidden");
    if (open) m.removeAttribute("hidden"); else m.setAttribute("hidden", "");
    t.setAttribute("aria-expanded", String(open));
  });
})();
</script>`;

/** Pull the reusable chrome out of a rendered lab page. */
export function extractShell(html) {
  const head = between(html, /<head[\s\S]*?<\/head>/i);
  const nav = stripRocketLoader(
    between(html, /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*navToggle[\s\S]*?<\/script>/i)
  );
  return {
    // Stylesheets, font preconnects and the favicon, in their original order.
    links: absolutize(
      (head.match(/<link\b[^>]*>/gi) || [])
        .filter((l) => /rel="(stylesheet|icon|preconnect)"/i.test(l))
        .join("\n")
    ),
    header: absolutize(between(html, /<header id="header"[\s\S]*?<\/header>/i)),
    footer: absolutize(between(html, /<footer class="footer"[\s\S]*?<\/footer>/i)),
    navScript: nav || FALLBACK_NAV,
  };
}

async function getShell(env, ctx) {
  let cached = null;
  try {
    cached = await env.PAGES.get(SHELL_KEY, "json");
  } catch { /* fall through to a fetch */ }

  const fresh = cached && Date.now() - new Date(cached.fetchedAt).getTime() < SHELL_TTL_MS;
  if (fresh) return cached.shell;

  const refresh = (async () => {
    try {
      const res = await fetch(LAB_URL, { cf: { cacheTtl: 300 } });
      if (!res.ok) return null;
      const shell = extractShell(await res.text());
      if (!shell.header) return null; // a shell without chrome is not an upgrade
      await env.PAGES.put(SHELL_KEY, JSON.stringify({ fetchedAt: new Date().toISOString(), shell }));
      return shell;
    } catch {
      return null;
    }
  })();

  // With a stale copy in hand, refresh in the background and serve immediately.
  if (cached?.shell) {
    if (ctx?.waitUntil) ctx.waitUntil(refresh);
    return cached.shell;
  }
  return (await refresh) || { links: "", header: "", footer: "", navScript: "" };
}

/* ── slugs ──────────────────────────────────────────────────────────────── */

/** Readable, URL-safe, stable. Diacritics folded so "Renée" and "Renee" agree. */
export function slugify(name) {
  return String(name || "")
    .normalize("NFD")
    // Strip combining marks so "Renée" and "Renee" resolve to one slug.
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Resolve the slug an entity should own.
 *
 * The same entity searched twice must land on the same URL — links and rankings
 * depend on it — so an existing mapping for this sourceHash always wins. A
 * collision with a *different* entity gets a short hash suffix rather than
 * stealing the name, because taking over someone else's URL would break every
 * link already pointing at it.
 */
export function resolveSlug({ base, sourceHash, taken }) {
  const root = base || sourceHash;
  const owner = taken?.get?.(root);
  if (!owner || owner === sourceHash) return root;
  return `${root}-${String(sourceHash).slice(0, 6)}`;
}

export const pathFor = (kind, slug) => `${BASE}/${KINDS[kind] || "people"}/${slug}`;
export const urlFor = (kind, slug) => `${SITE}${pathFor(kind, slug)}`;

/* ── the indexing gate ──────────────────────────────────────────────────── */

/**
 * Should search engines index this page?
 *
 * Everything here is a reason NOT to publish a claim under someone's name. The
 * first is the important one: the pipeline can and does resolve the wrong
 * person, and it already knows when it might have — that state must never be
 * indexed under the name it guessed at.
 *
 * @returns {{index: boolean, reason: string|null}}
 */
export function indexDecision(page) {
  if (!page) return { index: false, reason: "no page" };
  if (page.suppressed) return { index: false, reason: "removed at request" };
  if (page.anchorUnverified) return { index: false, reason: "identity not confirmed" };
  if (page.confidence != null && page.confidence < 0.6) return { index: false, reason: "low-confidence classification" };
  if (!page.profile?.name) return { index: false, reason: "no resolved name" };
  if (!(page.matches || []).length) return { index: false, reason: "no matches found" };
  return { index: true, reason: null };
}

/* ── rendering ──────────────────────────────────────────────────────────── */

const truncate = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n - 1).replace(/\s\S*$/, "") + "…";
};

function jsonLd(page, kind, canonical) {
  const p = page.profile || {};
  const node = {
    "@context": "https://schema.org",
    "@type": kind === "company" ? "Organization" : "Person",
    name: p.name,
    url: canonical,
    description: truncate(p.arc || p.company_description || "", 300),
  };
  // Only links that survived validateOutputUrl upstream reach the page, so
  // sameAs is built from checked URLs rather than anything the model emitted.
  const sameAs = [p.linkedin, p.x].filter(Boolean);
  if (sameAs.length) node.sameAs = sameAs;
  if (kind === "person" && p.current_company) {
    node.worksFor = { "@type": "Organization", name: p.current_company };
  }
  if (kind === "person" && p.current_role) node.jobTitle = p.current_role;

  /* JSON inside a <script> block needs MORE than JSON.stringify.
     stringify escapes quotes but leaves `<` alone, so a name containing
     "</script>" closes the block and everything after it is parsed as HTML —
     a live XSS vector, since these names come from a model reading arbitrary
     web pages. Escaping < > & as unicode sequences keeps the JSON valid and
     inert. */
  return JSON.stringify(node, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

const linkList = (obj) =>
  [
    obj.linkedin ? `<a class="link-btn" href="${esc(obj.linkedin)}" rel="noopener nofollow" target="_blank">LinkedIn</a>` : "",
    obj.x ? `<a class="link-btn" href="${esc(obj.x)}" rel="noopener nofollow" target="_blank">X</a>` : "",
    !obj.linkedin && !obj.x && obj.url ? `<a class="link-btn" href="${esc(obj.url)}" rel="noopener nofollow" target="_blank">Source</a>` : "",
  ].join("");

/**
 * Render the full page.
 *
 * @param linkedSlugs Map of match name → {kind, slug} for matches that already
 *   have their own page. Those become INTERNAL links, which is the actual SEO
 *   mechanism here: the corpus becomes a crawlable graph instead of a pile of
 *   orphans. Matches without a page yet link out and gain an internal link once
 *   somebody searches them.
 */
export function renderEntityPage(page, { linkedSlugs = new Map(), shell = null } = {}) {
  const kind = page.kind === "company" ? "company" : "person";
  const p = page.profile || {};
  const canonical = urlFor(kind, page.slug);
  const { index } = indexDecision(page);

  const noun = kind === "company" ? "Companies" : "People";
  const title = kind === "company"
    ? `${p.name} — similar companies, research and latest activity`
    : `${p.name} — similar people, research and latest activity`;
  const description = truncate(
    p.arc || p.company_description ||
      `${p.name}${p.current_role ? `, ${p.current_role}` : ""} — ${noun.toLowerCase()} with a similar profile.`,
    180
  );

  const matches = (page.matches || []).map((m) => {
    const link = linkedSlugs.get(m.name);
    const heading = link
      ? `<a href="${esc(pathFor(link.kind, link.slug))}">${esc(m.name)}</a>`
      : esc(m.name);
    return `<article class="card match">
        <h3 class="match-name">${heading}</h3>
        <p class="match-role">${esc([m.role, m.company].filter(Boolean).join(" · "))}</p>
        ${m.arc ? `<p class="match-arc">${esc(m.arc)}</p>` : ""}
        ${m.note ? `<p class="match-note"><b>Why:</b> ${esc(m.note)}</p>` : ""}
        <div class="links">${linkList(m)}</div>
      </article>`;
  }).join("\n");

  const traits = (p.traits || [])
    .map((t) => `<span class="chip">${esc(t.value || t.axis)}</span>`)
    .join("");

  const papers = (page.papers || []).map((a) => `<article class="card paper">
        <div class="paper-meta">${a.category ? `<span class="paper-cat">${esc(a.category)}</span>` : ""}<span>${esc(a.year || "")}</span></div>
        <h3 class="paper-title">${esc(a.title)}</h3>
        ${a.authors?.length ? `<p class="paper-authors">${esc(a.authors.slice(0, 3).join(", "))}</p>` : ""}
        <div class="links"><a class="link-btn" href="${esc(a.url)}" rel="noopener nofollow" target="_blank">Read on arXiv</a></div>
      </article>`).join("\n");

  const feed = (page.feed?.items || []).slice(0, 20).map((i) => `<div class="card feed-card">
        <div class="feed-item-head">
          <h3 class="feed-title"><a href="${esc(i.url)}" rel="noopener nofollow" target="_blank">${esc(i.title)}</a></h3>
          ${i.date ? `<span class="feed-date">${esc(i.date)}</span>` : ""}
        </div>
        ${i.source || i.about ? `<p class="feed-meta">${esc([i.source, i.about].filter(Boolean).join(" · "))}</p>` : ""}
      </div>`).join("\n");

  const updated = String(page.updatedAt || "").slice(0, 10);

  const sh = shell || { links: "", header: "", footer: "", navScript: "" };

  /* Structure mirrors site/index.html exactly: the shared header, then a
     .hero, then .stage holding .card sections, then the shared footer. Reusing
     the lab's own class names is what makes these pages indistinguishable from
     it — .results, .card.match, .chips, .papers and .feed all pick up the lab
     stylesheet without a single new rule. */
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
<meta name="robots" content="${index ? "index, follow" : "noindex, follow"}">
<meta property="og:type" content="${kind === "company" ? "website" : "profile"}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE}/images/site-logo.png">
<meta property="twitter:card" content="summary_large_image">
<meta property="twitter:title" content="${esc(title)}">
<meta property="twitter:description" content="${esc(description)}">
${sh.links}
<script type="application/ld+json">
${jsonLd(page, kind, canonical)}
</script>
</head>
<body class="entity-page">
${sh.header}

<header class="hero">
  <span class="lab-eyebrow"><a href="${BASE}/">CANONICAL LABS · LOOKALIKE FINDER</a></span>
  <h1>${esc(p.name)}</h1>
  <p>${esc([p.current_role, p.current_company, p.location].filter(Boolean).join(" · "))}</p>
</header>

<section class="stage">
  ${p.arc ? `<div class="card source-card">
    <div class="source-head">
      <div>
        <h2 class="source-name">${esc(p.name)}</h2>
        <p class="source-sub">${esc([p.current_role, p.current_company, p.location].filter(Boolean).join(" · "))}</p>
      </div>
      <div class="links">${linkList(p)}</div>
    </div>
    <!-- Must match COPY[kind].arcLabel in site/app.js: this page and the lab
         render the same report, and pushState moves users between them. -->
    <p class="label">${kind === "company" ? "Background" : "Career arc"}</p>
    <p class="arc">${esc(p.arc)}</p>
    ${traits ? `<p class="label">Defining traits</p><div class="chips">${traits}</div>` : ""}
  </div>` : ""}

  ${matches ? `<section class="entity-block">
    <h2 class="results-title">${kind === "company" ? "Companies with a similar shape" : "People with similar career DNA"}</h2>
    <div class="results">${matches}</div>
  </section>` : ""}

  ${papers ? `<section class="entity-block">
    <h2 class="results-title">Related research on arXiv</h2>
    <p class="papers-sub">Who else is working on this.</p>
    <div class="papers">${papers}</div>
  </section>` : ""}

  ${feed ? `<section class="entity-block">
    <h2 class="results-title">Latest activity</h2>
    <p class="papers-sub">Newest first. <span class="feed-caveat">Dates are publisher estimates and may be approximate.</span></p>
    <div class="feed">${feed}</div>
  </section>` : ""}

  <footer class="entity-meta">
    <p>
      Last updated ${esc(updated)} ·
      <a href="${BASE}/?d=${encodeURIComponent(page.input || p.name)}">Run this search again</a>
    </p>
    <p>
      Generated by an AI system from public web sources; it may be incomplete or
      inaccurate${kind === "person" ? ", or describe a different person with the same name" : ""}.
      ${kind === "person"
        ? `<a href="${BASE}/remove/people/${encodeURIComponent(page.slug)}">This is me — remove this page</a>`
        : `<a href="${BASE}/remove/companies/${encodeURIComponent(page.slug)}">Request removal</a>`}
    </p>
  </footer>
</section>

${sh.footer}
${sh.navScript}
</body>
</html>`;
}

/* ── sitemap ────────────────────────────────────────────────────────────── */

/** Only indexable pages. A sitemap that lists noindex URLs wastes crawl budget
    and tells Google we don't know our own mind. */
export function renderSitemap(entries) {
  const urls = (entries || [])
    .filter((e) => e.index)
    .map((e) =>
      `  <url><loc>${esc(urlFor(e.kind, e.slug))}</loc>` +
      (e.updatedAt ? `<lastmod>${esc(String(e.updatedAt).slice(0, 10))}</lastmod>` : "") +
      `</url>`
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`;
}

/* ── routing ────────────────────────────────────────────────────────────── */

/**
 * Handle a request arriving on the public site route.
 *
 * Returns a Response, or `null` meaning "not ours — pass through to origin".
 * Returning null is the default for anything unrecognised: this route sits over
 * a page that currently cannot fail, so the bar for taking over a request is
 * that we positively recognise it.
 *
 * Reads KV and nothing else. No model call, no Exa call, no quota — crawlers
 * hit these constantly and a page view must never cost money.
 */
export async function handleSiteRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (!path.startsWith(`${BASE}/`) && path !== BASE) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!env.PAGES) return null; // not configured yet — behave exactly as before

  const rest = path.slice(BASE.length).replace(/^\/+/, "");

  if (rest === "sitemap.xml") {
    const entries = await listPages(env);
    return new Response(renderSitemap(entries), {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  // The removal form. Every entity page links here, so this must exist or the
  // opt-out is a dead link — which would make the whole policy theatre.
  /* Path segments, not a query string. A Cloudflare route pattern of
     `remove*` matched the bare /remove but not /remove/ or /remove?x=1, while
     `/companies/*` handles both — so the removal page uses the shape that
     demonstrably works rather than relying on query-string matching. */
  if (rest === "remove" || rest.startsWith("remove/")) {
    const [, kindSeg, slugSeg] = rest.split("/");
    const slug = decodeURIComponent(slugSeg || "").slice(0, 120);
    const kindParam = kindSeg === "companies" ? "companies" : "people";
    return new Response(renderRemovePage(slug, kindParam), {
      headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow" },
    });
  }

  const [kindPath, slug] = rest.split("/");
  const kind = KIND_BY_PATH[kindPath];
  // The lab page itself, its assets, and anything else we don't own.
  if (!kind || !slug) return null;

  const key = await env.PAGES.get(`slug:${kind}:${decodeURIComponent(slug)}`);
  if (!key) {
    // A URL that looks like ours but has no page behind it. Pass through so the
    // user gets the normal lab page rather than a dead end — and so a typo in a
    // shared link doesn't render a 404 branded as ours.
    return null;
  }

  const page = await env.PAGES.get(`page:${key}`, "json");
  if (!page) return null;

  if (page.suppressed) {
    // 410 Gone, not 404: it tells crawlers this URL is intentionally retired and
    // gets it dropped from the index faster than a soft 404 would.
    return new Response("This page has been removed at the subject's request.", {
      status: 410,
      headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" },
    });
  }

  // Internal links to matches that already have their own page — the thing that
  // turns a pile of pages into a crawlable graph.
  const linkedSlugs = new Map();
  for (const m of page.matches || []) {
    if (!m.name) continue;
    for (const k of ["person", "company"]) {
      const hit = await env.PAGES.get(`slug:${k}:${slugify(m.name)}`);
      if (hit) { linkedSlugs.set(m.name, { kind: k, slug: slugify(m.name) }); break; }
    }
  }

  const shell = await getShell(env, ctx);
  const html = renderEntityPage(page, { linkedSlugs, shell });
  const { index } = indexDecision(page);
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=600",
      ...(index ? {} : { "x-robots-tag": "noindex, follow" }),
    },
  });
}

/** Every stored page, for the sitemap. */
export async function listPages(env) {
  const out = [];
  let cursor;
  do {
    const res = await env.PAGES.list({ prefix: "page:", cursor, limit: 1000 });
    for (const k of res.keys) {
      const page = await env.PAGES.get(k.name, "json");
      if (!page) continue;
      out.push({
        kind: page.kind === "company" ? "company" : "person",
        slug: page.slug,
        updatedAt: page.updatedAt,
        index: indexDecision(page).index,
      });
    }
    cursor = res.list_complete ? null : res.cursor;
  } while (cursor);
  return out;
}

/** The opt-out form. Deliberately plain: one button, no account, no proof. */
export function renderRemovePage(slug, kindPath) {
  const label = kindPath === "companies" ? "company" : "person";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Remove this page — Canonical Lookalike Finder</title>
<link rel="stylesheet" href="/css/style.css">
<link rel="stylesheet" href="${BASE}/style.css">
</head>
<body>
<header class="hero">
  <span class="lab-eyebrow"><a href="${BASE}/">CANONICAL LABS · LOOKALIKE FINDER</a></span>
  <h1>Remove this page</h1>
  <p>We'll take it down straight away. No account, no proof, no waiting.</p>
</header>
<main class="stage">
  <div class="card source-card">
    <p class="label">Page</p>
    <p class="arc"><code>${esc(pathFor(label, slug))}</code></p>
    <p class="label">Why (optional)</p>
    <form id="f">
      <textarea id="reason" rows="3" style="width:100%" placeholder="Anything you want us to know"></textarea>
      <div class="modal-actions" style="margin-top:1rem">
        <button class="btn" type="submit">Remove this page</button>
      </div>
    </form>
    <p class="entity-disclaimer" id="msg"></p>
  </div>
</main>
<script>
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = document.getElementById("msg");
  msg.textContent = "Removing…";
  try {
    const res = await fetch("https://labs-api.canonical.cc/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: ${JSON.stringify(slug)},
        kind: ${JSON.stringify(kindPath)},
        reason: document.getElementById("reason").value.slice(0, 300),
      }),
    });
    msg.textContent = res.ok
      ? "Done — this page has been removed. It may take a few days to drop out of search results."
      : "Something went wrong. Email ai@canonical.cc and we'll do it by hand.";
  } catch {
    msg.textContent = "Something went wrong. Email ai@canonical.cc and we'll do it by hand.";
  }
});
</script>
</body>
</html>`;
}
