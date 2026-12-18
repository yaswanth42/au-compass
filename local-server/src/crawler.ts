import crypto from 'node:crypto';
import { sanitizeKnowledgeText } from './guardrails.js';
import type { CanonicalDocument, CrawlFailure, DocumentTable } from './types.js';

function normalizeUrl(rawUrl: string): string {
  const u = new URL(rawUrl.trim());
  const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}`;
}

function isApprovedUrl(rawUrl: string, allowedDomains: string[]): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

const EXCLUDED_PREFIXES = ['/login', '/netbanking', '/admin', '/wp-admin', '/api/', '/cdn-cgi/'];
const EXCLUDED_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.css', '.js', '.zip', '.xml'];

function isExcludedUrl(rawUrl: string): boolean {
  try {
    const low = new URL(rawUrl).pathname.toLowerCase();
    return (
      EXCLUDED_PREFIXES.some((p) => low.startsWith(p)) ||
      EXCLUDED_EXTS.some((e) => low.endsWith(e))
    );
  } catch {
    return true;
  }
}

function extractLocUrls(xml: string): string[] {
  const urls: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    const candidate = m[1]?.trim();
    if (candidate) urls.push(candidate);
  }
  return urls;
}

function parseRobotsDisallow(robotsTxt: string): { disallowed: string[]; crawlDelayMs: number } {
  const disallowed: string[] = [];
  let inStar = false;
  let crawlDelayMs = 650;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    if (/^user-agent:\s*\*/i.test(line)) {
      inStar = true;
      continue;
    }
    if (/^user-agent:/i.test(line)) {
      inStar = false;
      continue;
    }
    if (!inStar) continue;
    const dis = /^disallow:\s*(\S+)/i.exec(line);
    if (dis?.[1]) disallowed.push(dis[1]);
    const delay = /^crawl-delay:\s*(\d+(?:\.\d+)?)/i.exec(line);
    if (delay?.[1]) {
      crawlDelayMs = Math.max(650, Math.round(Number(delay[1]) * 1000));
    }
  }
  return { disallowed, crawlDelayMs };
}

function extractTablesFromHtml(html: string): DocumentTable[] {
  const tables: DocumentTable[] = [];
  for (const match of html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)) {
    const inner = match[1];
    const headers: string[] = [];
    for (const th of inner.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)) {
      headers.push(th[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    }
    const rows: string[][] = [];
    for (const tr of inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells: string[] = [];
      for (const td of tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
        cells.push(td[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (headers.length > 0 || rows.length > 0) {
      tables.push({ caption: null, headers, rows });
    }
  }
  return tables;
}

function stripHtml(html: string): { title: string; cleanText: string; tables: DocumentTable[] } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : 'AU Bank Public Page';
  const tables = extractTablesFromHtml(html);
  const noScripts = html
    .replace(/<(script|style|noscript|nav|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { title, cleanText: sanitizeKnowledgeText(noScripts), tables };
}

function inferCategory(url: string, title: string): string {
  const combined = `${url} ${title}`.toLowerCase();
  if (combined.includes('service-fee') || combined.includes('charge') || combined.includes('tariff')) {
    return 'Service fees & charges';
  }
  if (combined.includes('notice') || combined.includes('regulatory-update')) {
    return 'Notice board & regulatory updates';
  }
  if (combined.includes('disclosure') || combined.includes('privacy') || combined.includes('policy')) {
    return 'Policies & disclosures';
  }
  if (combined.includes('contact') || combined.includes('complaint') || combined.includes('support') || combined.includes('faq')) {
    return 'FAQs & support';
  }
  return 'Product pages';
}

export interface ControlledCrawlOptions {
  sitemapUrl: string;
  allowedDomains: string[];
  maxUrls: number;
  minDelayMs?: number;
}

export interface ControlledCrawlResult {
  discoveredUrls: number;
  skippedExcluded: number;
  redirectsResolved: number;
  duplicatesCollapsed: number;
  documents: CanonicalDocument[];
  failures: CrawlFailure[];
}

async function fetchTextSafe(url: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; finalUrl: string; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'AUCompassControlledCrawler/1.0 (+polite-rate-limited)',
        Accept: 'text/html,application/xml,text/plain;q=0.9',
      },
    });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, finalUrl: resp.url || url, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function runControlledSitemapCrawl(
  options: ControlledCrawlOptions,
): Promise<ControlledCrawlResult> {
  const baseOrigin = new URL(options.sitemapUrl).origin;
  let disallowed: string[] = [];
  let delayMs = Math.max(650, options.minDelayMs ?? 650);

  try {
    const robots = await fetchTextSafe(`${baseOrigin}/robots.txt`, 5000);
    if (robots.ok) {
      const parsed = parseRobotsDisallow(robots.text);
      disallowed = parsed.disallowed;
      delayMs = Math.max(delayMs, parsed.crawlDelayMs);
    }
  } catch {
    // Proceed conservatively with minimum 650ms polite delay
  }

  const candidateUrls: string[] = [];
  let skippedExcluded = 0;

  try {
    const sitemapResp = await fetchTextSafe(options.sitemapUrl, 8000);
    if (sitemapResp.ok) {
      const locs = extractLocUrls(sitemapResp.text);
      const childSitemaps = locs.filter((u) => u.endsWith('.xml')).slice(0, 5);
      const directPages = locs.filter((u) => !u.endsWith('.xml'));
      candidateUrls.push(...directPages);

      for (const child of childSitemaps) {
        if (candidateUrls.length >= options.maxUrls * 2) break;
        await new Promise((r) => setTimeout(r, delayMs));
        try {
          const childResp = await fetchTextSafe(child, 8000);
          if (childResp.ok) {
            candidateUrls.push(...extractLocUrls(childResp.text).filter((u) => !u.endsWith('.xml')));
          }
        } catch {
          // Ignore child sitemap failure cleanly
        }
      }
    }
  } catch {
    // Handled gracefully below if zero URLs discovered
  }

  const filtered: string[] = [];
  const seenUrls = new Set<string>();
  for (const raw of candidateUrls) {
    if (!isApprovedUrl(raw, options.allowedDomains) || isExcludedUrl(raw)) {
      skippedExcluded += 1;
      continue;
    }
    const pathname = new URL(raw).pathname;
    if (disallowed.some((rule) => rule !== '/' && pathname.startsWith(rule))) {
      skippedExcluded += 1;
      continue;
    }
    const norm = normalizeUrl(raw);
    if (!seenUrls.has(norm)) {
      seenUrls.add(norm);
      filtered.push(norm);
    }
  }

  const capped = filtered.slice(0, Math.min(options.maxUrls, 100));
  const documents: CanonicalDocument[] = [];
  const failures: CrawlFailure[] = [];
  const seenHashes = new Set<string>();
  let duplicatesCollapsed = 0;
  let redirectsResolved = 0;

  for (const targetUrl of capped) {
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      const page = await fetchTextSafe(targetUrl, 8000);
      if (!page.ok) {
        failures.push({
          url: targetUrl,
          error: `HTTP ${page.status}`,
          timestamp: new Date().toISOString(),
        });
        continue;
      }
      const canonical = normalizeUrl(page.finalUrl);
      if (!isApprovedUrl(canonical, options.allowedDomains)) {
        skippedExcluded += 1;
        continue;
      }
      if (canonical !== targetUrl) {
        redirectsResolved += 1;
      }
      const { title, cleanText, tables } = stripHtml(page.text);
      if (cleanText.length < 40) continue;

      const hash = crypto.createHash('sha256').update(cleanText, 'utf8').digest('hex');
      if (seenHashes.has(hash)) {
        duplicatesCollapsed += 1;
        continue;
      }
      seenHashes.add(hash);

      const today = new Date().toISOString().slice(0, 10);
      documents.push({
        doc_id: `crawl-${crypto.createHash('md5').update(canonical).digest('hex').slice(0, 10)}`,
        url: targetUrl,
        canonical_url: canonical,
        title,
        category: inferCategory(canonical, title),
        content_type: 'html',
        language: 'EN',
        published_at: today,
        effective_date: today,
        crawled_at: new Date().toISOString(),
        content_hash: hash,
        version: 1,
        status: 'CURRENT',
        clean_text: cleanText.slice(0, 12000),
        tables,
        product_tags: [],
      });
    } catch (err) {
      failures.push({
        url: targetUrl,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }
  }

  return {
    discoveredUrls: filtered.length,
    skippedExcluded,
    redirectsResolved,
    duplicatesCollapsed,
    documents,
    failures,
  };
}
