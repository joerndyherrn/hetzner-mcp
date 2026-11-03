import { type Context, UserError } from "../context.js";
import { str, type ToolDef, tool } from "./common.js";

const INDEX_URL = "https://docs.hetzner.com/llms.txt";
const DOCS_HOST = "docs.hetzner.com";

export interface DocEntry {
  title: string;
  url: string;
  description: string;
  section: string;
}

/** Parses the `- [Title](url): description` lines of llms.txt, keeping the current heading. */
export function parseDocsIndex(text: string): DocEntry[] {
  const entries: DocEntry[] = [];
  let section = "";
  for (const line of text.split("\n")) {
    const heading = line.match(/^#{2,4}\s+(.*)/);
    if (heading) section = heading[1]!.trim();
    const link = line.match(/^\s*-\s+\[([^\]]+)\]\((https?:[^)]+)\)(?::\s*(.*))?/);
    if (link) entries.push({ title: link[1]!, url: link[2]!, description: link[3] ?? "", section });
  }
  return entries;
}

export function searchDocs(entries: DocEntry[], query: string, limit = 8): DocEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries
    .map((e) => {
      const title = e.title.toLowerCase();
      const rest = `${e.description} ${e.section} ${e.url}`.toLowerCase();
      const score = terms.reduce(
        (s, t) => s + (title.includes(t) ? 3 : 0) + (rest.includes(t) ? 1 : 0),
        0,
      );
      const matched = terms.filter((t) => title.includes(t) || rest.includes(t)).length;
      return { e, score, matched };
    })
    .filter((r) => r.matched > 0)
    .sort((a, b) => b.matched - a.matched || b.score - a.score)
    .slice(0, limit)
    .map((r) => r.e);
}

/** Reduces an HTML article to readable text (headings, paragraphs, lists, code). */
export function htmlToText(html: string): string {
  const main =
    html.match(/<main[\s\S]*?<\/main>/i)?.[0] ??
    html.match(/<article[\s\S]*?<\/article>/i)?.[0] ??
    html;
  return main
    .replace(/<(script|style|nav|footer|header|svg|button)[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-4])[^>]*>/gi, (_, level: string) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<(p|pre|table)[^>]*>/gi, "\n\n")
    .replace(/<(div|br|tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

let index: { expires: number; entries: Promise<DocEntry[]> } | undefined;

export function docsTools(ctx: Context): ToolDef[] {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const load = async (url: string) => {
    const response = await doFetch(url, {
      headers: { "user-agent": "hetzner-mcp" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new UserError(`${url}: HTTP ${response.status}`);
    // Redirects are followed, but must stay on the docs host.
    if (response.url && new URL(response.url).hostname !== DOCS_HOST) {
      throw new UserError(`${url} redirected away from ${DOCS_HOST}.`);
    }
    return response.text();
  };
  const entries = () => {
    if (!index || index.expires < Date.now()) {
      const pending = load(INDEX_URL).then(parseDocsIndex);
      pending.catch(() => {
        index = undefined;
      });
      index = { expires: Date.now() + 86_400_000, entries: pending };
    }
    return index.entries;
  };

  return [
    tool({
      name: "hetzner_docs_search",
      title: "Search the official Hetzner documentation",
      description:
        "Searches docs.hetzner.com (Cloud, dedicated servers, Storage Box, DNS, networking, billing) and returns matching articles with links. Works without credentials. Prefer this over guessing product behaviour.",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'floating ip configuration'" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      },
      required: ["query"],
      run: async (args) => {
        const results = searchDocs(
          await entries(),
          String(args.query ?? ""),
          Number(args.limit ?? 8),
        );
        if (!results.length) return "No matching articles.";
        return results
          .map((r) => `- [${r.title}](${r.url}) (${r.section}): ${r.description}`)
          .join("\n");
      },
    }),
    tool({
      name: "hetzner_docs_read",
      title: "Read a Hetzner documentation article",
      description:
        "Fetches an article from docs.hetzner.com as plain text (use links from hetzner_docs_search).",
      properties: { url: { type: "string", description: "https://docs.hetzner.com/... URL" } },
      required: ["url"],
      run: async (args) => {
        const raw = str(args.url) ?? "";
        const url = URL.canParse(raw) ? new URL(raw) : undefined;
        if (url?.protocol !== "https:" || url.hostname !== DOCS_HOST) {
          throw new UserError(`Only https://${DOCS_HOST}/ URLs are allowed.`);
        }
        const text = htmlToText(await load(url.href));
        return text.length > 30_000 ? `${text.slice(0, 30_000)}\n… (article truncated)` : text;
      },
    }),
  ];
}
