import { test } from "node:test";
import assert from "node:assert/strict";
import { advisoryLevel, buildIntel, CISA_ADVISORIES_URL, IntelCache, INFOCON_URL, KEV_URL, NEWS_FEEDS, parseFeed, parseKev, parseNvd, plainText, safeUrl, STATUS_PAGES, type Fetcher } from "../src/intel.ts";
import { startServer } from "../src/server.ts";

const NOW = new Date("2026-12-09T12:00:00Z");

const RSS = `<?xml version="1.0"?><rss><channel><title>x</title>
<item><title><![CDATA[Hackers exploit zero-day in VPN &amp; firewall]]></title><link>https://news.example/a</link>
<pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Patch &lt;b&gt;now&lt;/b&gt;.&lt;/p&gt;</description></item>
<item><title>Bad link</title><link>javascript:alert(1)</link></item>
<item><title>Older story</title><link>https://news.example/b</link><pubDate>Mon, 07 Dec 2026 09:00:00 GMT</pubDate></item>
</channel></rss>`;
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">Ransomware hits a hospital</title>
<link rel="replies" href="https://atom.example/comments"/><link rel="alternate" href="https://atom.example/post"/>
<updated>2026-12-09T08:00:00Z</updated><summary>Short &#8217;summary&#x2019;</summary></entry></feed>`;
const KEV = { vulnerabilities: [
  { cveID: "CVE-2026-1111", vendorProject: "Acme", product: "Gateway", vulnerabilityName: "Acme Gateway RCE", dateAdded: "2026-12-08", dueDate: "2026-12-29", knownRansomwareCampaignUse: "Known", shortDescription: "Remote code execution." },
  { cveID: "CVE-2026-2222", vendorProject: "Beta", product: "Mail", vulnerabilityName: "Beta Mail auth bypass", dateAdded: "2026-11-20", knownRansomwareCampaignUse: "Unknown" },
  { cveID: "CVE-2020-0001", vendorProject: "Old", product: "Thing", vulnerabilityName: "Old", dateAdded: "2021-11-03" },
  { cveID: "not-a-cve", dateAdded: "2026-12-09" },
] };
const NVD = { vulnerabilities: [
  { cve: { id: "CVE-2026-3333", published: "2026-12-07T10:00:00.000", descriptions: [{ lang: "en", value: "Critical flaw in widget." }], metrics: { cvssMetricV31: [{ cvssData: { baseScore: 9.1, baseSeverity: "CRITICAL" } }] }, configurations: [{ nodes: [{ cpeMatch: [{ criteria: "cpe:2.3:a:widget_co:widget_server:*:*:*:*:*:*:*:*" }] }] }] } },
  { cve: { id: "CVE-2026-1111", published: "2026-12-06T10:00:00.000", descriptions: [{ lang: "en", value: "Acme RCE." }], metrics: { cvssMetricV40: [{ cvssData: { baseScore: 9.8, baseSeverity: "CRITICAL" } }] } } },
] };

test("RSS: titles and summaries become plain text; only http(s) links are kept", () => {
  const items = parseFeed(RSS, "News", NOW);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, "Hackers exploit zero-day in VPN & firewall");
  assert.equal(items[0]!.summary, "Patch now .");
  assert.equal(items[0]!.published, "2026-12-08T10:00:00.000Z");
  assert.ok(items[0]!.tags.includes("zero-day"));
  assert.ok(items.every((i) => i.url.startsWith("https://")));
});

test("Atom: uses the alternate link and decodes numeric entities", () => {
  const [e] = parseFeed(ATOM, "Blog", NOW);
  assert.equal(e!.url, "https://atom.example/post");
  assert.equal(e!.summary, "Short ’summary’");
  assert.deepEqual(e!.tags, ["ransomware"]);
});

test("safeUrl and plainText refuse script content", () => {
  assert.equal(safeUrl("javascript:alert(1)"), "");
  assert.equal(safeUrl("data:text/html,x"), "");
  assert.equal(safeUrl(" https://a.example/x "), "https://a.example/x");
  assert.equal(plainText("<script>alert(1)</script>hi"), "hi");
});

test("KEV: newest first, counts for the last 30 days, ransomware flag, daily bars", () => {
  const k = parseKev(KEV, NOW);
  assert.equal(k.total, 3, "invalid ids dropped");
  assert.equal(k.items[0]!.cve, "CVE-2026-1111");
  assert.equal(k.items[0]!.ransomware, true);
  assert.equal(k.last30, 2);
  assert.equal(k.ransomware30, 1);
  assert.equal(k.daily.length, 30);
  assert.equal(k.daily.reduce((a, b) => a + b, 0), 2);
  assert.equal(k.daily[28], 1, "yesterday's addition is second to last");
  assert.throws(() => parseKev({}, NOW));
});

test("NVD: highest score first, vendor and product from the CPE", () => {
  const v = parseNvd(NVD);
  assert.deepEqual(v.map((x) => x.cve), ["CVE-2026-1111", "CVE-2026-3333"]);
  assert.equal(v[1]!.vendor, "widget co");
  assert.equal(v[1]!.product, "widget server");
  assert.equal(v[1]!.severity, "critical");
});

test("advisory levels", () => {
  assert.equal(advisoryLevel("CISA Issues Emergency Directive on X"), "critical");
  assert.equal(advisoryLevel("CISA Adds Two Known Exploited Vulnerabilities to Catalog"), "high");
  assert.equal(advisoryLevel("Siemens ICS Advisory: vulnerabilities in PLC"), "info");
});

function fakeFetch(overrides: Record<string, () => Response> = {}): { fetch: Fetcher; calls: string[] } {
  const calls: string[] = [];
  const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
  const fetch: Fetcher = async (url) => {
    calls.push(url);
    for (const [k, f] of Object.entries(overrides)) if (url.startsWith(k)) return f();
    if (url === KEV_URL) return json(KEV);
    if (url.startsWith("https://services.nvd.nist.gov/")) return json(NVD);
    if (url === INFOCON_URL) return json({ status: "yellow" });
    if (url === CISA_ADVISORIES_URL) return new Response(`<rss><channel><item><title>CISA Adds One Known Exploited Vulnerability to Catalog</title><link>https://www.cisa.gov/a</link><pubDate>Tue, 08 Dec 2026 15:00:00 GMT</pubDate></item></channel></rss>`);
    const sp = STATUS_PAGES.find((s) => s.url === url);
    if (sp) return json({ status: { indicator: sp.name === "GitHub" ? "minor" : "none", description: sp.name === "GitHub" ? "Partially Degraded Service" : "All Systems Operational" } });
    if (NEWS_FEEDS.some((f) => f.url === url)) return new Response(RSS);
    return new Response("nope", { status: 404 });
  };
  return { fetch, calls };
}

test("report: merges feeds, de-duplicates news, builds alerts, survives a failing source", async () => {
  const { fetch } = fakeFetch({ "https://krebsonsecurity.com/": () => new Response("down", { status: 503 }) });
  const r = await buildIntel(fetch, NOW);
  assert.equal(r.news.length, 2, "the same links from several feeds show once");
  assert.equal(r.kev[0]!.cve, "CVE-2026-1111");
  assert.equal(r.nvd.find((v) => v.cve === "CVE-2026-1111")?.kev, true, "NVD items on the KEV list are marked");
  assert.equal(r.infocon, "yellow");
  const titles = r.alerts.map((a) => a.title);
  assert.ok(titles[0]!.startsWith("Exploited now: CVE-2026-1111"), "newly exploited first");
  assert.ok(titles.some((t) => t.startsWith("GitHub: Partially")));
  assert.ok(titles.some((t) => t.includes("YELLOW")));
  assert.ok(titles.some((t) => t.includes("CISA Adds")));
  assert.equal(r.stats.advisories7, 1);
  const krebs = r.sources.find((s) => s.name === "Krebs on Security");
  assert.deepEqual(krebs, { name: "Krebs on Security", ok: false, error: "HTTP 503" });
});

test("cache: one fetch per TTL, concurrent callers share it, fresh waits a minute", async () => {
  const { fetch, calls } = fakeFetch();
  let now = NOW.getTime();
  const c = new IntelCache(fetch, 15 * 60_000, () => now);
  await Promise.all([c.get(), c.get()]);
  const first = calls.length;
  await c.get(true);
  assert.equal(calls.length, first, "fresh within a minute reuses the report");
  now += 2 * 60_000;
  await c.get();
  assert.equal(calls.length, first, "still inside the TTL");
  await c.get(true);
  assert.equal(calls.length, first * 2, "fresh after a minute refetches");
});

test("GET /api/intel: demo data in demo mode, live feeds through the injected fetch", async () => {
  const demo = await startServer({ port: 0, demo: true, storePath: null });
  const { fetch } = fakeFetch();
  const live = await startServer({ port: 0, demo: true, storePath: null, intelFetch: fetch });
  try {
    const d = await (await globalThis.fetch(demo.url + "api/intel", { headers: { "x-cw-token": demo.token } })).json();
    assert.ok(d.news.length > 0 && d.kev.length > 0 && d.alerts.length > 0);
    assert.equal((await globalThis.fetch(demo.url + "api/intel")).status, 401, "token required like every API route");
    const l = await (await globalThis.fetch(live.url + "api/intel", { headers: { "x-cw-token": live.token } })).json();
    assert.equal(l.kev[0].cve, "CVE-2026-1111");
  } finally {
    await demo.close();
    await live.close();
  }
});
