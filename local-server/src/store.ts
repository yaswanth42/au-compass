import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runControlledSitemapCrawl } from './crawler.js';
import { sanitizeKnowledgeText } from './guardrails.js';
import { buildSeedConflicts, buildSeedDocuments, buildSeedFacts } from './seedKnowledge.js';
import type {
  CanonicalDocument,
  ConflictRecord,
  CrawlFailure,
  CrawlStatusResponse,
  DocumentTable,
  StructuredFact,
} from './types.js';

export interface SessionTurn {
  role: string;
  query: string;
  category: string;
  productTags: string[];
}

export interface SessionState {
  conversationId: string;
  lastCategory: string;
  lastProductTags: string[];
  lastTopicSummary: string;
  turns: SessionTurn[];
  expiresAt: number;
}

const EXCLUDED_PREFIXES = ['/login', '/netbanking', '/admin', '/wp-admin', '/api/'];
const EXCLUDED_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.css', '.js', '.zip'];

export function normalizeUrl(rawUrl: string): string {
  const u = new URL(rawUrl.trim());
  const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}`;
}

export function isApprovedUrl(rawUrl: string, allowedDomains: string[]): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function isExcludedUrl(rawUrl: string): boolean {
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

function extractTablesFromHtml(html: string): DocumentTable[] {
  const tables: DocumentTable[] = [];
  const tableMatches = html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi);
  for (const match of tableMatches) {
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

export class LocalKnowledgeAndSessionStore {
  private docs: CanonicalDocument[] = [];
  private facts: StructuredFact[] = [];
  private conflicts: ConflictRecord[] = [];
  private sessions = new Map<string, SessionState>();
  private lastCrawl: CrawlStatusResponse;

  private readonly docsFile: string;
  private readonly factsFile: string;
  private readonly conflictsFile: string;
  private readonly sessionsFile: string;

  constructor(
    private readonly dataDir: string,
    private readonly sessionTtlSeconds: number,
    private readonly crawlIntervalHours: number,
  ) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.docsFile = path.join(this.dataDir, 'canonical_documents.json');
    this.factsFile = path.join(this.dataDir, 'structured_facts.json');
    this.conflictsFile = path.join(this.dataDir, 'conflicts.json');
    this.sessionsFile = path.join(this.dataDir, 'sessions.json');

    this.loadOrSeed();
    const now = new Date();
    const next = new Date(now.getTime() + this.crawlIntervalHours * 3600_000);
    this.lastCrawl = {
      job_id: 'seed-init',
      status: 'COMPLETED',
      trigger: 'startup_seed',
      started_at: now.toISOString(),
      finished_at: now.toISOString(),
      last_successful_update: now.toISOString(),
      next_scheduled_refresh: next.toISOString(),
      urls_discovered: this.listDocuments(false).length,
      urls_indexed: this.listDocuments(false).length,
      urls_skipped_excluded: 0,
      redirects_resolved: 0,
      duplicates_collapsed: 0,
      stale_documents: this.countStaleDocuments(),
      unresolved_conflicts: this.conflicts.length,
      failures: [],
    };
  }

  private loadOrSeed(): void {
    const seedDocs = buildSeedDocuments();
    if (fs.existsSync(this.docsFile)) {
      this.docs = JSON.parse(fs.readFileSync(this.docsFile, 'utf8')) as CanonicalDocument[];
      const existingIds = new Set(this.docs.map((d) => d.doc_id));
      for (const sd of seedDocs) {
        if (!existingIds.has(sd.doc_id)) {
          this.docs.push(sd);
        }
      }
    } else {
      this.docs = seedDocs;
    }

    const seedFacts = buildSeedFacts();
    if (fs.existsSync(this.factsFile)) {
      this.facts = JSON.parse(fs.readFileSync(this.factsFile, 'utf8')) as StructuredFact[];
      const existingFactIds = new Set(this.facts.map((f) => f.fact_id));
      for (const sf of seedFacts) {
        if (!existingFactIds.has(sf.fact_id)) {
          this.facts.push(sf);
        }
      }
    } else {
      this.facts = seedFacts;
    }

    if (fs.existsSync(this.conflictsFile)) {
      this.conflicts = JSON.parse(fs.readFileSync(this.conflictsFile, 'utf8')) as ConflictRecord[];
    } else {
      this.conflicts = buildSeedConflicts();
    }

    if (fs.existsSync(this.sessionsFile)) {
      const arr = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8')) as SessionState[];
      const nowSec = Math.floor(Date.now() / 1000);
      for (const s of arr) {
        if (s.expiresAt >= nowSec) {
          this.sessions.set(s.conversationId, s);
        }
      }
    }
    this.persist();
  }

  private persist(): void {
    fs.writeFileSync(this.docsFile, JSON.stringify(this.docs, null, 2), 'utf8');
    fs.writeFileSync(this.factsFile, JSON.stringify(this.facts, null, 2), 'utf8');
    fs.writeFileSync(this.conflictsFile, JSON.stringify(this.conflicts, null, 2), 'utf8');
    fs.writeFileSync(
      this.sessionsFile,
      JSON.stringify([...this.sessions.values()], null, 2),
      'utf8',
    );
  }

  private extractAndDetectConflicts(doc: CanonicalDocument): void {
    const slug = doc.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'au-product';

    for (const tbl of doc.tables) {
      for (const row of tbl.rows) {
        if (row.length < 2) continue;
        const metricName = row[0].trim();
        const metricValue = row[1].trim();
        if (!metricName || !metricValue) continue;
        const factId = `ext-${crypto.createHash('md5').update(`${doc.canonical_url}::${metricName}`).digest('hex').slice(0, 10)}`;
        const candidate: StructuredFact = {
          fact_id: factId,
          product_slug: slug,
          product_name: doc.title,
          category: doc.category,
          fact_type: metricName.toLowerCase().includes('fee') || metricName.toLowerCase().includes('charge') ? 'fee' : 'eligibility',
          metric_name: metricName,
          metric_value: metricValue,
          unit: metricValue.includes('₹') ? 'INR' : 'policy',
          conditions: row[2] ?? `Extracted from ${doc.title}`,
          effective_date: doc.effective_date,
          source_url: doc.canonical_url,
          doc_version: doc.version,
          status: 'CURRENT',
        };

        const existingIdx = this.facts.findIndex((f) => f.fact_id === factId);
        if (existingIdx >= 0) {
          this.facts[existingIdx] = candidate;
        } else {
          this.facts.push(candidate);
        }

        // Dynamic active-source conflict detection across distinct canonical URLs
        const competing = this.facts.filter(
          (f) =>
            f.status === 'CURRENT' &&
            f.source_url !== doc.canonical_url &&
            f.metric_name.toLowerCase() === metricName.toLowerCase() &&
            f.metric_value.toLowerCase() !== metricValue.toLowerCase(),
        );
        for (const other of competing) {
          const conflictId = `conflict-${crypto.createHash('md5').update([metricName.toLowerCase(), doc.canonical_url, other.source_url].sort().join('|')).digest('hex').slice(0, 10)}`;
          if (!this.conflicts.some((c) => c.conflict_id === conflictId)) {
            this.conflicts.push({
              conflict_id: conflictId,
              product_slug: slug,
              metric_name: metricName,
              values: [other.metric_value, metricValue],
              source_urls: [other.source_url, doc.canonical_url],
              detected_at: new Date().toISOString(),
              resolution_status: 'UNRESOLVED',
            });
          }
        }
      }
    }
  }

  upsertDocument(incoming: CanonicalDocument): 'created' | 'unchanged' | 'updated_version' {
    const sameUrl = this.docs.filter((d) => d.canonical_url === incoming.canonical_url);
    if (sameUrl.length === 0) {
      this.docs.push(incoming);
      this.extractAndDetectConflicts(incoming);
      this.persist();
      return 'created';
    }
    const latest = sameUrl.reduce((a, b) => (a.version >= b.version ? a : b));
    if (latest.content_hash === incoming.content_hash) {
      latest.crawled_at = incoming.crawled_at;
      this.persist();
      return 'unchanged';
    }
    for (const d of sameUrl) {
      if (d.status === 'CURRENT') d.status = 'SUPERSEDED';
    }
    const nextDoc: CanonicalDocument = {
      ...incoming,
      version: latest.version + 1,
      doc_id: `${incoming.doc_id}-v${latest.version + 1}`,
      status: 'CURRENT',
    };
    this.docs.push(nextDoc);
    this.extractAndDetectConflicts(nextDoc);
    this.persist();
    return 'updated_version';
  }

  listDocuments(includeSuperseded = false, requestedDate?: string | null): CanonicalDocument[] {
    if (requestedDate) {
      const byUrl = new Map<string, CanonicalDocument[]>();
      for (const doc of this.docs) {
        const list = byUrl.get(doc.canonical_url) ?? [];
        list.push(doc);
        byUrl.set(doc.canonical_url, list);
      }
      const selected: CanonicalDocument[] = [];
      for (const group of byUrl.values()) {
        const eligible = group
          .filter((d) => d.effective_date <= requestedDate)
          .sort(
            (a, b) =>
              b.effective_date.localeCompare(a.effective_date) || b.version - a.version,
          );
        if (eligible.length > 0) {
          selected.push(eligible[0]);
        } else {
          const cur = group.find((d) => d.status === 'CURRENT');
          if (cur) selected.push(cur);
        }
      }
      return selected;
    }
    return includeSuperseded ? [...this.docs] : this.docs.filter((d) => d.status === 'CURRENT');
  }

  listFacts(): StructuredFact[] {
    return [...this.facts];
  }

  listConflicts(): ConflictRecord[] {
    return [...this.conflicts];
  }

  countStaleDocuments(): number {
    const cutoff = Date.now() - this.crawlIntervalHours * 3600_000;
    let stale = 0;
    for (const doc of this.docs) {
      if (doc.status !== 'CURRENT') continue;
      const ms = Date.parse(doc.crawled_at);
      if (Number.isNaN(ms) || ms < cutoff) stale += 1;
    }
    return stale;
  }

  getCrawlStatus(): CrawlStatusResponse {
    return {
      ...this.lastCrawl,
      stale_documents: this.countStaleDocuments(),
      unresolved_conflicts: this.conflicts.length,
    };
  }

  refresh(options: {
    mode: 'seed_snapshot' | 'local_snapshot_dir';
    trigger: 'admin_manual' | 'scheduled_24h';
    snapshotDir?: string;
    maxUrls?: number;
  }): CrawlStatusResponse {
    const started = new Date();
    const jobId = `crawl-${crypto.randomBytes(4).toString('hex')}`;

    if (options.mode === 'seed_snapshot') {
      const seedDocs = buildSeedDocuments();
      for (const doc of seedDocs) {
        this.upsertDocument(doc);
      }
      const finished = new Date();
      this.lastCrawl = {
        job_id: jobId,
        status: 'COMPLETED',
        trigger: options.trigger,
        started_at: started.toISOString(),
        finished_at: finished.toISOString(),
        last_successful_update: finished.toISOString(),
        next_scheduled_refresh: new Date(
          finished.getTime() + this.crawlIntervalHours * 3600_000,
        ).toISOString(),
        urls_discovered: seedDocs.length,
        urls_indexed: seedDocs.length,
        urls_skipped_excluded: 0,
        redirects_resolved: 0,
        duplicates_collapsed: 0,
        stale_documents: this.countStaleDocuments(),
        unresolved_conflicts: this.conflicts.length,
        failures: [],
      };
      return this.getCrawlStatus();
    }

    if (!options.snapshotDir || !fs.existsSync(options.snapshotDir)) {
      throw new Error(`Snapshot directory does not exist: ${options.snapshotDir ?? '(empty)'}`);
    }

    const htmlFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(html?|txt)$/i.test(entry.name)) htmlFiles.push(full);
      }
    };
    walk(options.snapshotDir);

    const capped = htmlFiles.slice(0, options.maxUrls ?? 5000);
    const seenHashes = new Set<string>();
    const failures: CrawlFailure[] = [];
    let indexed = 0;
    let duplicates = 0;

    for (const filePath of capped) {
      const rel = path.relative(options.snapshotDir, filePath).replaceAll('\\', '/');
      const syntheticUrl = `https://www.au.bank.in/${rel}`;
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const { title, cleanText, tables } = stripHtml(raw);
        if (cleanText.length < 20) continue;
        const hash = crypto.createHash('sha256').update(cleanText, 'utf8').digest('hex');
        if (seenHashes.has(hash)) {
          duplicates += 1;
          continue;
        }
        seenHashes.add(hash);
        const today = new Date().toISOString().slice(0, 10);
        this.upsertDocument({
          doc_id: `snap-${crypto.createHash('md5').update(syntheticUrl).digest('hex').slice(0, 10)}`,
          url: syntheticUrl,
          canonical_url: syntheticUrl,
          title,
          category: inferCategory(syntheticUrl, title),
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
        indexed += 1;
      } catch (err) {
        failures.push({
          url: syntheticUrl,
          error: err instanceof Error ? err.message : String(err),
          timestamp: new Date().toISOString(),
        });
      }
    }

    const finished = new Date();
    this.lastCrawl = {
      job_id: jobId,
      status: failures.length > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED',
      trigger: options.trigger,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      last_successful_update:
        indexed > 0 ? finished.toISOString() : this.lastCrawl.last_successful_update,
      next_scheduled_refresh: new Date(
        finished.getTime() + this.crawlIntervalHours * 3600_000,
      ).toISOString(),
      urls_discovered: capped.length,
      urls_indexed: indexed,
      urls_skipped_excluded: 0,
      redirects_resolved: 0,
      duplicates_collapsed: duplicates,
      stale_documents: this.countStaleDocuments(),
      unresolved_conflicts: this.conflicts.length,
      failures,
    };
    return this.getCrawlStatus();
  }

  async refreshFromSitemap(options: {
    sitemapUrl: string;
    allowedDomains: string[];
    maxUrls?: number;
    trigger: 'admin_manual' | 'scheduled_24h';
  }): Promise<CrawlStatusResponse> {
    const started = new Date();
    const jobId = `crawl-${crypto.randomBytes(4).toString('hex')}`;
    const result = await runControlledSitemapCrawl({
      sitemapUrl: options.sitemapUrl,
      allowedDomains: options.allowedDomains,
      maxUrls: options.maxUrls ?? 25,
    });
    for (const doc of result.documents) {
      this.upsertDocument(doc);
    }
    const finished = new Date();
    this.lastCrawl = {
      job_id: jobId,
      status: result.failures.length > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED',
      trigger: options.trigger,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      last_successful_update:
        result.documents.length > 0 ? finished.toISOString() : this.lastCrawl.last_successful_update,
      next_scheduled_refresh: new Date(
        finished.getTime() + this.crawlIntervalHours * 3600_000,
      ).toISOString(),
      urls_discovered: result.discoveredUrls,
      urls_indexed: result.documents.length,
      urls_skipped_excluded: result.skippedExcluded,
      redirects_resolved: result.redirectsResolved,
      duplicates_collapsed: result.duplicatesCollapsed,
      stale_documents: this.countStaleDocuments(),
      unresolved_conflicts: this.conflicts.length,
      failures: result.failures,
    };
    return this.getCrawlStatus();
  }

  getSession(conversationId: string): SessionState {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [id, s] of this.sessions.entries()) {
      if (s.expiresAt < nowSec) this.sessions.delete(id);
    }
    return (
      this.sessions.get(conversationId) ?? {
        conversationId,
        lastCategory: '',
        lastProductTags: [],
        lastTopicSummary: '',
        turns: [],
        expiresAt: nowSec + this.sessionTtlSeconds,
      }
    );
  }

  saveSession(state: SessionState): void {
    state.expiresAt = Math.floor(Date.now() / 1000) + this.sessionTtlSeconds;
    state.turns = state.turns.slice(-10);
    this.sessions.set(state.conversationId, state);
    this.persist();
  }

  deleteSession(conversationId: string): void {
    this.sessions.delete(conversationId);
    this.persist();
  }
}
