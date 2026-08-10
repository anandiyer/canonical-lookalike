/* arXiv research lookup — "who is publishing on what this entity works on".
 *
 * Uses arXiv's public Atom API directly: no key, no new secret, no cost. That
 * is the reason it isn't routed through Exa like everything else here.
 *
 * The XML is parsed with regexes rather than a DOM. Workers has no DOMParser,
 * and pulling in a parser for six fields would be the larger sin. The parse is
 * deliberately narrow and total: a field it cannot find comes back empty, and
 * an entry it cannot make sense of is skipped rather than half-built.
 *
 * HONEST EMPTY STATE. arXiv is rich for an AI-infrastructure company and
 * genuinely empty for a payments company. When there is nothing relevant this
 * returns [], and the UI says so — padding the block with loose matches would
 * make the feature actively misleading, which is worse than absent.
 */

const ARXIV_API = "https://export.arxiv.org/api/query";

// arXiv rejects very long boolean queries and gets vaguer with each extra OR
// term, so the term list is capped rather than passed through.
const MAX_TERMS = 4;
const DEFAULT_LIMIT = 6;

/* ── query construction ─────────────────────────────────────────────────── */

/**
 * Build an arXiv `search_query` from free-text topics.
 *
 * Terms are quoted and OR'd across title and abstract. Quoting matters: an
 * unquoted multi-word term is parsed as separate tokens and returns noise.
 * Characters with meaning in the arXiv query grammar are stripped rather than
 * escaped — there is no escape syntax to use.
 */
export function buildArxivQuery(terms) {
  const cleaned = (terms || [])
    .map((t) => String(t || "").replace(/["()\\:+\-]/g, " ").replace(/\s+/g, " ").trim())
    .filter((t) => t.length >= 3 && t.length <= 60)
    .slice(0, MAX_TERMS);

  if (!cleaned.length) return null;
  return cleaned.map((t) => `(ti:"${t}" OR abs:"${t}")`).join(" OR ");
}

/* ── Atom parsing ───────────────────────────────────────────────────────── */

const ENTRY = /<entry\b[\s\S]*?<\/entry>/g;

/** Text of the first matching child tag, unescaped and whitespace-collapsed. */
function tagText(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? unescapeXml(m[1]).replace(/\s+/g, " ").trim() : "";
}

function unescapeXml(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    // Ampersand last, or the entities above get double-decoded.
    .replace(/&amp;/g, "&");
}

/**
 * Parse an arXiv Atom feed into plain paper objects.
 *
 * Exported for tests — this is the part most likely to break silently when
 * arXiv adjusts its markup, and the part with no network in it.
 */
export function parseArxivFeed(xml) {
  const out = [];
  for (const entry of String(xml || "").match(ENTRY) || []) {
    const id = tagText(entry, "id");
    const title = tagText(entry, "title");
    // An entry with no title or no link isn't renderable; skip rather than
    // emit a card with a blank heading.
    if (!title || !id) continue;

    const authors = [...entry.matchAll(/<author\b[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map((m) => unescapeXml(m[1]).replace(/\s+/g, " ").trim())
      .filter(Boolean);

    const category =
      (entry.match(/<arxiv:primary_category\b[^>]*\bterm="([^"]+)"/) ||
        entry.match(/<category\b[^>]*\bterm="([^"]+)"/) || [])[1] || "";

    const published = tagText(entry, "published");

    out.push({
      title,
      // The Atom id IS the abstract URL. Normalized to https so it never
      // renders as a mixed-content link.
      url: id.replace(/^http:/, "https:"),
      authors: authors.slice(0, 6),
      authorCount: authors.length,
      published: published.slice(0, 10),
      year: published.slice(0, 4),
      category,
      summary: tagText(entry, "summary").slice(0, 400),
    });
  }
  return out;
}

/* ── fetch ──────────────────────────────────────────────────────────────── */

/**
 * Search arXiv for papers on the given topics.
 *
 * Never throws and never blocks a run: arXiv being slow or down degrades this
 * block to empty, exactly like the empty-result case. The rest of the report
 * is unaffected.
 *
 * @param terms  topical phrases, e.g. ["retrieval augmented generation"]
 * @returns {Promise<{papers: Array, query: string|null, reason: string|null}>}
 */
export async function searchArxiv(terms, { limit = DEFAULT_LIMIT, signal } = {}) {
  const query = buildArxivQuery(terms);
  if (!query) return { papers: [], query: null, reason: "no usable research topics for this entity" };

  const url =
    `${ARXIV_API}?search_query=${encodeURIComponent(query)}` +
    `&start=0&max_results=${limit}&sortBy=relevance&sortOrder=descending`;

  try {
    const res = await fetch(url, {
      signal,
      // arXiv asks API users to identify themselves.
      headers: { "user-agent": "canonical-labs-lookalike/1.0 (+https://canonical.cc/labs/lookalike)" },
    });
    if (!res.ok) return { papers: [], query, reason: `arXiv returned ${res.status}` };
    const papers = parseArxivFeed(await res.text());
    return {
      papers,
      query,
      reason: papers.length ? null : "no arXiv papers matched these topics",
    };
  } catch (err) {
    return { papers: [], query, reason: `arXiv was unreachable (${String(err?.message || err)})` };
  }
}
