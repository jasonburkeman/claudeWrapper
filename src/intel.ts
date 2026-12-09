// IT command center feed: security news, exploited and new critical vulnerabilities, alerts and
// service health, from free public sources (no API keys, no cost).
//
// Used by both the local server (src/server.ts, GET /api/intel) and the hosted Worker
// (deploy/cloudflare/worker.ts answers /api/intel itself, so the container's egress stays limited
// to Anthropic and GitHub). So: no Node or Worker-only APIs here, only fetch and plain parsing.
//
// Everything is read-only public data. Nothing about the user is sent: requests carry a generic
// User-Agent and no cookies or keys.

export interface NewsItem { id: string; title: string; url: string; source: string; published: string; summary: string; tags: string[] }
export interface Vuln {
  cve: string; title: string; vendor: string; product: string; published: string;
  /** CVSS base score when known (NVD). */
  score: number | null;
  severity: "critical" | "high" | "medium" | "low" | "unknown";
  /** On CISA's Known Exploited Vulnerabilities list. */
  kev: boolean; ransomware: boolean; dueDate: string | null; action: string; url: string;
}
export interface IntelAlert { id: string; level: "critical" | "high" | "info"; title: string; source: string; url: string; at: string }
export interface ServiceStatus { name: string; indicator: "none" | "minor" | "major" | "critical" | "maintenance" | "unknown"; description: string; url: string }
export interface IntelReport {
  generatedAt: string;
  news: NewsItem[];
  kev: Vuln[];
  nvd: Vuln[];
  alerts: IntelAlert[];
  status: ServiceStatus[];
  /** SANS Internet Storm Center threat level: green, yellow, orange, red (null if unknown). */
  infocon: string | null;
  stats: { kevTotal: number; kevLast30: number; kevRansomware30: number; criticalLast7: number; advisories7: number; kevDaily: number[] };
  sources: { name: string; ok: boolean; error?: string }[];
}

export const NEWS_FEEDS = [
  { name: "BleepingComputer", url: "https://www.bleepingcomputer.com/feed/" },
  { name: "The Hacker News", url: "https://feeds.feedburner.com/TheHackersNews" },
  { name: "Krebs on Security", url: "https://krebsonsecurity.com/feed/" },
  { name: "SANS ISC", url: "https://isc.sans.edu/rssfeed_full.xml" },
  { name: "SecurityWeek", url: "https://www.securityweek.com/feed/" },
];
export const KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
export const CISA_ADVISORIES_URL = "https://www.cisa.gov/cybersecurity-advisories/all.xml";
export const INFOCON_URL = "https://isc.sans.edu/api/infocon?json";
export const STATUS_PAGES = [
  { name: "Anthropic", url: "https://status.anthropic.com/api/v2/status.json", page: "https://status.anthropic.com" },
  { name: "GitHub", url: "https://www.githubstatus.com/api/v2/status.json", page: "https://www.githubstatus.com" },
  { name: "Cloudflare", url: "https://www.cloudflarestatus.com/api/v2/status.json", page: "https://www.cloudflarestatus.com" },
];
export function nvdUrl(now: Date, days = 7): string {
  const iso = (d: Date) => d.toISOString().replace("Z", "");
  const start = new Date(now.getTime() - days * 86_400_000);
  return `https://services.nvd.nist.gov/rest/json/cves/2.0?pubStartDate=${iso(start)}&pubEndDate=${iso(now)}&cvssV3Severity=CRITICAL&resultsPerPage=100`;
}

const UA = "claudeWrapper-intel/1.0 (RSS reader)";
const FETCH_TIMEOUT_MS = 12_000;
const DAY = 86_400_000;

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

// ---------- small parsing helpers ----------

/** Only http(s) links reach the page (feeds could carry javascript: or data: URLs). */
export function safeUrl(u: string | undefined | null): string {
  if (!u) return "";
  try {
    const p = new URL(u.trim());
    return p.protocol === "https:" || p.protocol === "http:" ? p.toString() : "";
  } catch { return ""; }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
/** Text content of HTML: tags removed, entities decoded, whitespace collapsed. */
export function plainText(html: string): string {
  const noCdata = html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Decode once first: many feeds escape their HTML (&lt;p&gt;).
  const decoded = /&lt;[a-z/!]/i.test(noCdata) ? decodeEntities(noCdata) : noCdata;
  return decodeEntities(decoded.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m?.[1] ?? "";
}
function attr(block: string, name: string, a: string): string {
  // Atom: prefer rel="alternate" (or no rel) links.
  const re = new RegExp(`<${name}\\b([^>]*)/?>`, "gi");
  let first = "";
  for (const m of block.matchAll(re)) {
    const attrs = m[1] ?? "";
    const v = attrs.match(new RegExp(`\\b${a}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1] ?? "";
    const rel = attrs.match(/\brel\s*=\s*["']([^"']*)["']/i)?.[1];
    if (v && (!rel || rel === "alternate")) return v;
    first ||= v;
  }
  return first;
}
function clip(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; }
function isoOr(s: string, fallback: string): string {
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : fallback;
}
function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

const TAGS: [string, RegExp][] = [
  ["zero-day", /zero[- ]day|0-day/i],
  ["ransomware", /ransomware/i],
  ["exploited", /actively exploited|exploited in the wild|under attack|exploit(ed|ing)/i],
  ["breach", /breach|leak(ed)?|stolen data|data theft|exposed/i],
  ["patch", /patch(es|ed)?|update[sd]? fix|security update|fixes/i],
  ["malware", /malware|botnet|trojan|infostealer|stealer|backdoor|loader/i],
  ["phishing", /phishing|smishing|credential theft/i],
  ["AI", /\bAI\b|LLM|chatgpt|claude|gemini|copilot|machine learning/i],
  ["cloud", /\bAWS\b|azure|google cloud|\bGCP\b|cloudflare|kubernetes|cloud/i],
  ["Microsoft", /microsoft|windows|exchange|outlook|office 365|\bM365\b/i],
];
export function tagsFor(text: string): string[] {
  return TAGS.filter(([, re]) => re.test(text)).map(([t]) => t).slice(0, 3);
}

// ---------- parsers ----------

/** RSS 2.0 <item> or Atom <entry>. Tolerant of the usual feed quirks. */
export function parseFeed(xml: string, source: string, now = new Date()): NewsItem[] {
  const blocks = [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const atom = blocks.length === 0;
  if (atom) blocks.push(...[...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map((m) => m[0]));
  const out: NewsItem[] = [];
  for (const b of blocks) {
    const title = plainText(tag(b, "title"));
    const link = safeUrl(atom ? attr(b, "link", "href") || plainText(tag(b, "id")) : plainText(tag(b, "link")) || plainText(tag(b, "guid")));
    if (!title || !link) continue;
    const date = plainText(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date"));
    const summary = clip(plainText(tag(b, "description") || tag(b, "summary") || tag(b, "content")), 280);
    out.push({ id: hash(link), title: clip(title, 220), url: link, source, published: isoOr(date, now.toISOString()), summary, tags: tagsFor(`${title} ${summary}`) });
  }
  return out;
}

interface KevRaw { cveID?: string; vendorProject?: string; product?: string; vulnerabilityName?: string; dateAdded?: string; shortDescription?: string; requiredAction?: string; dueDate?: string; knownRansomwareCampaignUse?: string }
export function parseKev(json: unknown, now = new Date()): { items: Vuln[]; total: number; last30: number; ransomware30: number; daily: number[] } {
  const raw = (json as { vulnerabilities?: KevRaw[] })?.vulnerabilities;
  if (!Array.isArray(raw)) throw new Error("unexpected KEV format");
  const items: Vuln[] = raw.filter((v) => typeof v.cveID === "string" && /^CVE-\d{4}-\d+$/.test(v.cveID)).map((v) => ({
    cve: v.cveID!, title: clip(v.vulnerabilityName ?? "", 160), vendor: v.vendorProject ?? "", product: v.product ?? "",
    published: isoOr(v.dateAdded ?? "", ""), score: null, severity: "unknown" as const, kev: true,
    ransomware: (v.knownRansomwareCampaignUse ?? "").toLowerCase() === "known", dueDate: v.dueDate ?? null,
    action: clip(v.shortDescription || v.requiredAction || "", 300), url: `https://nvd.nist.gov/vuln/detail/${v.cveID}`,
  })).sort((a, b) => b.published.localeCompare(a.published));
  const since30 = now.getTime() - 30 * DAY;
  const recent = items.filter((v) => Date.parse(v.published) >= since30);
  // Additions per day for the last 30 days, oldest first (UTC days).
  const today = Math.floor(now.getTime() / DAY);
  const daily = Array.from({ length: 30 }, () => 0);
  for (const v of recent) {
    const idx = 29 - (today - Math.floor(Date.parse(v.published) / DAY));
    if (idx >= 0 && idx < 30) daily[idx]!++;
  }
  return { items: items.slice(0, 60), total: items.length, last30: recent.length, ransomware30: recent.filter((v) => v.ransomware).length, daily };
}

interface NvdMetric { cvssData?: { baseScore?: number; baseSeverity?: string } }
interface NvdCve { id?: string; published?: string; descriptions?: { lang?: string; value?: string }[]; metrics?: Record<string, NvdMetric[] | undefined>; configurations?: { nodes?: { cpeMatch?: { criteria?: string }[] }[] }[] }
export function parseNvd(json: unknown): Vuln[] {
  const raw = (json as { vulnerabilities?: { cve?: NvdCve }[] })?.vulnerabilities;
  if (!Array.isArray(raw)) throw new Error("unexpected NVD format");
  const out: Vuln[] = [];
  for (const { cve } of raw) {
    if (!cve?.id || !/^CVE-\d{4}-\d+$/.test(cve.id)) continue;
    const desc = cve.descriptions?.find((d) => d.lang === "en")?.value ?? "";
    let score: number | null = null, sev = "";
    for (const k of ["cvssMetricV31", "cvssMetricV40", "cvssMetricV30"]) {
      const m = cve.metrics?.[k]?.[0]?.cvssData;
      if (m?.baseScore !== undefined) { score = m.baseScore; sev = (m.baseSeverity ?? "").toLowerCase(); break; }
    }
    // cpe:2.3:a:vendor:product:...
    const cpe = cve.configurations?.[0]?.nodes?.[0]?.cpeMatch?.[0]?.criteria?.split(":") ?? [];
    const pretty = (s: string | undefined) => (s && s !== "*" ? s.replace(/_/g, " ") : "");
    out.push({
      cve: cve.id, title: clip(desc, 200), vendor: pretty(cpe[3]), product: pretty(cpe[4]), published: isoOr(cve.published ?? "", ""),
      score, severity: (["critical", "high", "medium", "low"].includes(sev) ? sev : score !== null && score >= 9 ? "critical" : "unknown") as Vuln["severity"],
      kev: false, ransomware: false, dueDate: null, action: clip(desc, 400), url: `https://nvd.nist.gov/vuln/detail/${cve.id}`,
    });
  }
  return out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.published.localeCompare(a.published));
}

export function parseStatus(json: unknown, name: string, page: string): ServiceStatus {
  const s = (json as { status?: { indicator?: string; description?: string } })?.status;
  const ind = s?.indicator ?? "unknown";
  return { name, indicator: (["none", "minor", "major", "critical", "maintenance"].includes(ind) ? ind : "unknown") as ServiceStatus["indicator"], description: s?.description ?? "Unknown", url: page };
}

export function parseInfocon(json: unknown): string | null {
  const s = (json as { status?: string })?.status?.toLowerCase();
  return s && ["green", "yellow", "orange", "red"].includes(s) ? s : null;
}

export function advisoryLevel(title: string): IntelAlert["level"] {
  if (/emergency directive|zero[- ]day|actively exploit|exploited in the wild/i.test(title)) return "critical";
  if (/known exploited|ransomware|#StopRansomware|alert|vulnerabilit/i.test(title) && !/\bICS\b|industrial/i.test(title)) return "high";
  return "info";
}

// ---------- building the report ----------

async function get(fetcher: Fetcher, url: string, kind: "text" | "json"): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetcher(url, { headers: { "user-agent": UA, accept: kind === "json" ? "application/json" : "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" }, signal: ctl.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return kind === "json" ? await res.json() : await res.text();
  } catch (e) {
    throw new Error(ctl.signal.aborted ? "timed out" : e instanceof Error ? e.message.slice(0, 120) : "failed");
  } finally { clearTimeout(timer); }
}

export async function buildIntel(fetcher: Fetcher, now = new Date()): Promise<IntelReport> {
  const sources: IntelReport["sources"] = [];
  async function attempt<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
    try { const v = await fn(); sources.push({ name, ok: true }); return v; }
    catch (e) { sources.push({ name, ok: false, error: e instanceof Error ? e.message : "failed" }); return null; }
  }
  const [newsLists, kev, nvd, advisories, infocon, status] = await Promise.all([
    Promise.all(NEWS_FEEDS.map((f) => attempt(f.name, async () => parseFeed(String(await get(fetcher, f.url, "text")), f.name, now)))),
    attempt("CISA KEV", async () => parseKev(await get(fetcher, KEV_URL, "json"), now)),
    attempt("NVD", async () => parseNvd(await get(fetcher, nvdUrl(now), "json"))),
    attempt("CISA advisories", async () => parseFeed(String(await get(fetcher, CISA_ADVISORIES_URL, "text")), "CISA", now)),
    attempt("SANS Infocon", async () => parseInfocon(await get(fetcher, INFOCON_URL, "json"))),
    Promise.all(STATUS_PAGES.map((s) => attempt(`${s.name} status`, async () => parseStatus(await get(fetcher, s.url, "json"), s.name, s.page)))),
  ]);

  // News: newest first, one copy of each link, no future-dated items pushed to the top.
  const seen = new Set<string>();
  const news = newsLists.flatMap((l) => l ?? []).map((n) => (Date.parse(n.published) > now.getTime() ? { ...n, published: now.toISOString() } : n))
    .sort((a, b) => b.published.localeCompare(a.published)).filter((n) => !seen.has(n.url) && seen.add(n.url)).slice(0, 80);

  // Mark NVD criticals that are also known exploited.
  const kevIds = new Set(kev?.items.map((v) => v.cve) ?? []);
  const nvdItems = (nvd ?? []).map((v) => (kevIds.has(v.cve) ? { ...v, kev: true } : v)).slice(0, 60);

  // Alerts: KEV additions in the last 2 days, CISA advisories this week, service trouble, raised Infocon.
  const alerts: IntelAlert[] = [];
  for (const v of kev?.items ?? []) {
    const added = Date.parse(v.published);
    if (!Number.isFinite(added)) continue;
    if (now.getTime() - added > 2 * DAY) break;
    alerts.push({ id: `kev-${v.cve}`, level: "critical", title: `Exploited now: ${v.cve} in ${[v.vendor, v.product].filter(Boolean).join(" ")}${v.ransomware ? " (used by ransomware)" : ""}`, source: "CISA KEV", url: v.url, at: v.published });
  }
  const weekAgo = now.getTime() - 7 * DAY;
  const advisoryItems = (advisories ?? []).filter((a) => Date.parse(a.published) >= weekAgo);
  for (const a of advisoryItems.slice(0, 15)) alerts.push({ id: `cisa-${a.id}`, level: advisoryLevel(a.title), title: a.title, source: "CISA", url: a.url, at: a.published });
  for (const s of status) {
    if (s && s.indicator !== "none" && s.indicator !== "unknown") {
      alerts.push({ id: `status-${s.name}`, level: s.indicator === "major" || s.indicator === "critical" ? "critical" : s.indicator === "maintenance" ? "info" : "high", title: `${s.name}: ${s.description}`, source: "Service status", url: s.url, at: now.toISOString() });
    }
  }
  if (infocon && infocon !== "green") alerts.push({ id: `infocon-${infocon}`, level: infocon === "red" || infocon === "orange" ? "critical" : "high", title: `SANS Internet Storm Center threat level is ${infocon.toUpperCase()}`, source: "SANS ISC", url: "https://isc.sans.edu/infocon.html", at: now.toISOString() });
  const rank = { critical: 0, high: 1, info: 2 } as const;
  alerts.sort((a, b) => rank[a.level] - rank[b.level] || b.at.localeCompare(a.at));

  return {
    generatedAt: now.toISOString(),
    news,
    kev: kev?.items.slice(0, 40) ?? [],
    nvd: nvdItems,
    alerts,
    status: status.filter((s): s is ServiceStatus => s !== null),
    infocon,
    stats: { kevTotal: kev?.total ?? 0, kevLast30: kev?.last30 ?? 0, kevRansomware30: kev?.ransomware30 ?? 0, criticalLast7: nvd?.length ?? 0, advisories7: advisoryItems.length, kevDaily: kev?.daily ?? [] },
    sources,
  };
}

/** One report per TTL, shared by everyone asking at once (so a page refresh doesn't refetch every feed). */
export class IntelCache {
  private value: { at: number; report: IntelReport } | null = null;
  private pending: Promise<IntelReport> | null = null;
  constructor(private fetcher: Fetcher, private ttlMs = 15 * 60_000, private clock = () => Date.now()) {}
  async get(fresh = false): Promise<IntelReport> {
    // "fresh" still waits at least a minute between full refetches (NVD allows few requests without a key).
    const age = this.value ? this.clock() - this.value.at : Infinity;
    if (this.value && age < (fresh ? 60_000 : this.ttlMs)) return this.value.report;
    this.pending ??= buildIntel(this.fetcher, new Date(this.clock())).then((report) => { this.value = { at: this.clock(), report }; return report; }).finally(() => { this.pending = null; });
    return this.pending;
  }
}

// ---------- demo data (demo mode and tests: no network) ----------

export function demoIntel(now = new Date()): IntelReport {
  const t = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
  const news: NewsItem[] = [
    ["Sample: vendor ships emergency patch for VPN zero-day under active attack", "BleepingComputer", 1],
    ["Sample: new infostealer campaign targets developers through fake npm packages", "The Hacker News", 3],
    ["Sample: ransomware gang claims breach of regional hospital network", "SecurityWeek", 5],
    ["Sample: Microsoft December Patch Tuesday fixes 3 exploited flaws", "Krebs on Security", 9],
    ["Sample: ISC Stormcast, scanning for exposed Kubernetes dashboards rises", "SANS ISC", 14],
    ["Sample: AI coding assistants and prompt injection in CI pipelines", "The Hacker News", 22],
  ].map(([title, source, h], i) => ({ id: `demo-n${i}`, title: String(title), url: "https://example.com/", source: String(source), published: t(Number(h)), summary: "Demo data: start the dashboard without --demo to see live feeds.", tags: tagsFor(String(title)) }));
  const kev: Vuln[] = [
    ["CVE-2026-0001", "ExampleSoft", "Edge VPN", "ExampleSoft Edge VPN authentication bypass", true, 6],
    ["CVE-2026-0002", "Contoso", "Mail Server", "Contoso Mail Server remote code execution", false, 30],
    ["CVE-2026-0003", "Fabrikam", "Router OS", "Fabrikam Router OS command injection", true, 80],
  ].map(([cve, vendor, product, title, rw, h]) => ({ cve: String(cve), vendor: String(vendor), product: String(product), title: String(title), published: t(Number(h)), score: null, severity: "unknown", kev: true, ransomware: Boolean(rw), dueDate: t(-21 * 24).slice(0, 10), action: "Demo data. Apply the vendor's update or stop using the product.", url: "https://example.com/" }));
  const nvd: Vuln[] = [
    ["CVE-2026-1001", "examplesoft", "edge vpn", 9.8], ["CVE-2026-1002", "northwind", "cms", 9.6], ["CVE-2026-1003", "tailspin", "backup agent", 9.1],
  ].map(([cve, vendor, product, score], i) => ({ cve: String(cve), vendor: String(vendor), product: String(product), title: `Demo: critical flaw in ${product}`, published: t(10 + i * 20), score: Number(score), severity: "critical", kev: i === 0, ransomware: false, dueDate: null, action: "Demo data.", url: "https://example.com/" }));
  return {
    generatedAt: now.toISOString(), news, kev, nvd,
    alerts: [
      { id: "demo-a1", level: "critical", title: "Exploited now: CVE-2026-0001 in ExampleSoft Edge VPN (used by ransomware)", source: "CISA KEV", url: "https://example.com/", at: t(6) },
      { id: "demo-a2", level: "high", title: "Sample: CISA adds two known exploited vulnerabilities to catalog", source: "CISA", url: "https://example.com/", at: t(20) },
      { id: "demo-a3", level: "info", title: "Sample: ICS advisory for industrial controllers", source: "CISA", url: "https://example.com/", at: t(40) },
    ],
    status: STATUS_PAGES.map((s) => ({ name: s.name, indicator: "none" as const, description: "All Systems Operational", url: s.page })),
    infocon: "green",
    stats: { kevTotal: 1480, kevLast30: 17, kevRansomware30: 4, criticalLast7: 3, advisories7: 2, kevDaily: [0, 1, 0, 2, 0, 0, 1, 0, 3, 0, 0, 1, 1, 0, 0, 2, 0, 0, 0, 1, 0, 2, 0, 0, 1, 0, 0, 1, 0, 1] },
    sources: [{ name: "demo", ok: true }],
  };
}
