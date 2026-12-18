import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { AuthError, LocalAuthService, type RequestClientMeta } from './auth.js';
import { loadConfig, type LocalServerConfig } from './config.js';
import { LocalCompassOrchestrator } from './orchestrator.js';
import { TRUSTED_SOURCE_DIRECTORY } from './seedKnowledge.js';
import { LocalKnowledgeAndSessionStore } from './store.js';
import { MetricsCollector } from './telemetry.js';
import type { ChatRequest } from './types.js';

export interface AppRuntime {
  config: LocalServerConfig;
  store: LocalKnowledgeAndSessionStore;
  auth: LocalAuthService;
  metrics: MetricsCollector;
  orchestrator: LocalCompassOrchestrator;
  activeConfigVersion: string;
  configHistory: Array<{ version: string; note: string }>;
}

export function createRuntime(overrides: Partial<LocalServerConfig> = {}): AppRuntime {
  const config = loadConfig(overrides);
  const store = new LocalKnowledgeAndSessionStore(
    config.dataDir,
    config.sessionTtlSeconds,
    config.crawlIntervalHours,
  );
  const auth = new LocalAuthService(config.dataDir);
  const metrics = new MetricsCollector();
  const orchestrator = new LocalCompassOrchestrator(config, store, metrics);
  return {
    config,
    store,
    auth,
    metrics,
    orchestrator,
    activeConfigVersion: config.configVersion,
    configHistory: [
      { version: '2026.11.0', note: 'Initial seeded baseline' },
      { version: config.configVersion, note: 'Active AU Compass v1 release' },
    ],
  };
}

const SESSION_COOKIE_NAME = 'au_compass_session';
const CSRF_COOKIE_NAME = 'au_compass_csrf';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;

interface AuthRateEntry {
  timestamps: number[];
}

const authRateBuckets = new Map<string, AuthRateEntry>();

function checkAuthRateLimit(ipAddress: string, maxRequests = 25, windowMs = 60_000): void {
  const now = Date.now();
  const entry = authRateBuckets.get(ipAddress) ?? { timestamps: [] };
  entry.timestamps = entry.timestamps.filter((ts) => now - ts < windowMs);
  if (entry.timestamps.length >= maxRequests) {
    throw new Error('RATE_LIMIT_EXCEEDED');
  }
  entry.timestamps.push(now);
  authRateBuckets.set(ipAddress, entry);
}

function isAllowedOrigin(origin: string | undefined): origin is string {
  if (!origin) return false;
  const configured = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.includes(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function buildSecurityAndCorsHeaders(
  req: http.IncomingMessage,
  isAuthRoute = false,
): Record<string, string | string[]> {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const headers: Record<string, string | string[]> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, Authorization, X-CSRF-Token',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };

  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers.Vary = 'Origin';
  } else if (isAuthRoute) {
    headers['Access-Control-Allow-Origin'] = 'http://localhost:5173';
    headers.Vary = 'Origin';
  } else {
    headers['Access-Control-Allow-Origin'] = '*';
  }

  if (isAuthRoute) {
    headers['Cache-Control'] = 'no-store, max-age=0';
    headers.Pragma = 'no-cache';
  }
  return headers;
}

function sendJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  options: { isAuthRoute?: boolean; setCookies?: string[] } = {},
): void {
  const body = JSON.stringify(payload);
  const headers = buildSecurityAndCorsHeaders(req, options.isAuthRoute);
  if (options.setCookies && options.setCookies.length > 0) {
    headers['Set-Cookie'] = options.setCookies;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = decodeURIComponent(part.slice(eqIdx + 1).trim());
    if (key) result[key] = val;
  }
  return result;
}

function extractSessionToken(req: http.IncomingMessage): {
  token: string | undefined;
  viaCookie: boolean;
} {
  const authHeader = req.headers.authorization;
  if (authHeader && typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match) {
      return { token: match[1].trim(), viaCookie: false };
    }
  }
  const cookies = parseCookies(req);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  return { token: cookieToken || undefined, viaCookie: Boolean(cookieToken) };
}

function isSecureRequest(req: http.IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https';
}

function buildAuthCookies(
  req: http.IncomingMessage,
  rawSessionToken: string,
): { cookies: string[]; csrfToken: string } {
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  return {
    csrfToken,
    cookies: [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureFlag}`,
      `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureFlag}`,
    ],
  };
}

function clearAuthCookies(req: http.IncomingMessage): string[] {
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  return [
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`,
    `${CSRF_COOKIE_NAME}=; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`,
  ];
}

function assertValidOriginAndCsrf(req: http.IncomingMessage, requireCsrfCookie: boolean): void {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (origin && !isAllowedOrigin(origin)) {
    throw new AuthError(403, 'Origin not permitted.');
  }

  const { viaCookie } = extractSessionToken(req);
  if (requireCsrfCookie && viaCookie) {
    const cookies = parseCookies(req);
    const cookieCsrf = cookies[CSRF_COOKIE_NAME] ?? '';
    const headerCsrfRaw = req.headers['x-csrf-token'];
    const headerCsrf = typeof headerCsrfRaw === 'string' ? headerCsrfRaw.trim() : '';
    const a = Buffer.from(cookieCsrf, 'utf8');
    const b = Buffer.from(headerCsrf, 'utf8');
    if (a.length === 0 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AuthError(403, 'Invalid or missing CSRF verification token.', 'CSRF_INVALID');
    }
  }
}

function extractClientMeta(req: http.IncomingMessage): RequestClientMeta {
  const fwd = req.headers['x-forwarded-for'];
  const ip =
    typeof fwd === 'string'
      ? fwd.split(',')[0].trim()
      : req.socket.remoteAddress ?? 'unknown';
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'Unknown client';
  return { ipAddress: ip, userAgent: ua };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export function createHttpServer(runtime: AppRuntime): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;
    const prefix = `/api/${runtime.config.apiVersion}`;
    const isAuthRoute = pathname.startsWith(`${prefix}/auth/`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, buildSecurityAndCorsHeaders(req, isAuthRoute));
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(req, res, 200, {
          status: 'ok',
          service: 'AU Compass Local Server',
          environment: runtime.config.appEnv,
          api_version: runtime.config.apiVersion,
          config_version: runtime.activeConfigVersion,
        });
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/sources`) {
        sendJson(req, res, 200, {
          official_domain: 'https://www.au.bank.in',
          sources: TRUSTED_SOURCE_DIRECTORY,
        });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/chat`) {
        const body = (await readJsonBody(req)) as unknown as ChatRequest;
        if (!body.query || typeof body.query !== 'string' || !body.query.trim()) {
          sendJson(req, res, 422, { detail: 'query must be a non-empty string' });
          return;
        }
        const clientId = req.socket.remoteAddress ?? 'anonymous';
        const response = await runtime.orchestrator.handleChat(body, clientId);
        sendJson(req, res, 200, response);
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith(`${prefix}/sessions/`)) {
        const convId = decodeURIComponent(pathname.slice(`${prefix}/sessions/`.length));
        runtime.store.deleteSession(convId);
        sendJson(req, res, 200, { status: 'deleted', conversation_id: convId });
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/crawl/status`) {
        sendJson(req, res, 200, runtime.store.getCrawlStatus());
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/admin/crawl/refresh`) {
        const token = req.headers['x-admin-token'];
        if (runtime.config.adminToken && token !== runtime.config.adminToken) {
          sendJson(req, res, 401, { detail: 'Invalid or missing X-Admin-Token header.' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.mode === 'sitemap_crawl') {
          const sitemapUrl =
            typeof body.sitemap_url === 'string' && body.sitemap_url.trim()
              ? body.sitemap_url.trim()
              : 'https://www.au.bank.in/sitemap.xml';
          const status = await runtime.store.refreshFromSitemap({
            sitemapUrl,
            allowedDomains: runtime.config.allowedDomains,
            maxUrls: typeof body.max_urls === 'number' ? Math.min(body.max_urls, 100) : 25,
            trigger: 'admin_manual',
          });
          runtime.orchestrator.refreshIndex();
          sendJson(req, res, 200, status);
          return;
        }
        const mode = body.mode === 'local_snapshot_dir' ? 'local_snapshot_dir' : 'seed_snapshot';
        const status = runtime.store.refresh({
          mode,
          trigger: 'admin_manual',
          snapshotDir: typeof body.snapshot_dir === 'string' ? body.snapshot_dir : undefined,
          maxUrls: typeof body.max_urls === 'number' ? body.max_urls : 5000,
        });
        runtime.orchestrator.refreshIndex();
        sendJson(req, res, 200, status);
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/documents`) {
        const includeSuperseded = url.searchParams.get('include_superseded') === 'true';
        sendJson(req, res, 200, runtime.store.listDocuments(includeSuperseded));
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/facts`) {
        sendJson(req, res, 200, runtime.store.listFacts());
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/conflicts`) {
        sendJson(req, res, 200, runtime.store.listConflicts());
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/metrics`) {
        const ollamaStatus = await runtime.orchestrator.inspectOllamaStatus();
        sendJson(req, res, 200, {
          environment: runtime.config.appEnv,
          llm_provider: ollamaStatus.active_model
            ? `ollama:${ollamaStatus.active_model}`
            : runtime.config.llmProvider === 'ollama'
              ? 'ollama (offline fallback)'
              : 'local_grounded',
          ollama: ollamaStatus,
          config_version: runtime.activeConfigVersion,
          documents_current: runtime.store.listDocuments(false).length,
          documents_total_versions: runtime.store.listDocuments(true).length,
          telemetry: runtime.metrics.snapshot(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/admin/config`) {
        sendJson(req, res, 200, {
          active_config_version: runtime.activeConfigVersion,
          api_version: runtime.config.apiVersion,
          max_output_tokens: runtime.config.maxOutputTokens,
          crawl_interval_hours: runtime.config.crawlIntervalHours,
          allowed_domains: runtime.config.allowedDomains,
          history: runtime.configHistory,
        });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/admin/config/rollback`) {
        const token = req.headers['x-admin-token'];
        if (runtime.config.adminToken && token !== runtime.config.adminToken) {
          sendJson(req, res, 401, { detail: 'Invalid or missing X-Admin-Token header.' });
          return;
        }
        const body = await readJsonBody(req);
        const target = typeof body.target_version === 'string' ? body.target_version : '';
        if (!runtime.configHistory.some((h) => h.version === target)) {
          sendJson(req, res, 404, { detail: 'Target configuration version not found.' });
          return;
        }
        runtime.activeConfigVersion = target;
        runtime.configHistory.push({
          version: target,
          note: `Rollback: ${typeof body.reason === 'string' ? body.reason : 'Admin rollback'}`,
        });
        sendJson(req, res, 200, {
          status: 'rolled_back',
          active_config_version: runtime.activeConfigVersion,
          history: runtime.configHistory,
        });
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/eval/summary`) {
        const reportPath = path.resolve(process.cwd(), '..', 'eval', 'results', 'latest_report.json');
        if (!fs.existsSync(reportPath)) {
          sendJson(req, res, 404, { detail: 'Benchmark report not yet generated. Run npm run eval.' });
          return;
        }
        sendJson(req, res, 200, JSON.parse(fs.readFileSync(reportPath, 'utf8')));
        return;
      }

      // Hardened Profile Authentication Routes (2-step verified signup, HttpOnly cookies, CSRF, lockout & sessions)
      if (isAuthRoute) {
        checkAuthRateLimit(extractClientMeta(req).ipAddress);
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/register`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const result = await runtime.auth.register({
          full_name: String(body.full_name ?? ''),
          email: String(body.email ?? ''),
          password: String(body.password ?? ''),
        });
        sendJson(req, res, 201, result, { isAuthRoute: true });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/verify-email`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const { user, token } = runtime.auth.verifyEmail(
          {
            email: String(body.email ?? ''),
            code: String(body.code ?? ''),
          },
          extractClientMeta(req),
        );
        const { cookies, csrfToken } = buildAuthCookies(req, token);
        sendJson(
          req,
          res,
          200,
          { user, csrf_token: csrfToken },
          { isAuthRoute: true, setCookies: cookies },
        );
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/resend-verification`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const result = await runtime.auth.resendVerification({
          email: String(body.email ?? ''),
        });
        sendJson(req, res, 200, result, { isAuthRoute: true });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/login`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const { user, token } = runtime.auth.login(
          {
            email: String(body.email ?? ''),
            password: String(body.password ?? ''),
          },
          extractClientMeta(req),
        );
        const { cookies, csrfToken } = buildAuthCookies(req, token);
        sendJson(
          req,
          res,
          200,
          { user, csrf_token: csrfToken },
          { isAuthRoute: true, setCookies: cookies },
        );
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/forgot-password`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const result = await runtime.auth.forgotPassword({
          email: String(body.email ?? ''),
        });
        sendJson(req, res, 200, result, { isAuthRoute: true });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/reset-password`) {
        assertValidOriginAndCsrf(req, false);
        const body = await readJsonBody(req);
        const result = runtime.auth.resetPassword({
          email: String(body.email ?? ''),
          reset_code: String(body.reset_code ?? ''),
          new_password: String(body.new_password ?? ''),
        });
        sendJson(
          req,
          res,
          200,
          result,
          { isAuthRoute: true, setCookies: clearAuthCookies(req) },
        );
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/change-password`) {
        assertValidOriginAndCsrf(req, true);
        const body = await readJsonBody(req);
        const { token } = extractSessionToken(req);
        const result = runtime.auth.changePassword(
          token,
          {
            current_password: String(body.current_password ?? ''),
            new_password: String(body.new_password ?? ''),
          },
          extractClientMeta(req),
        );
        const { cookies, csrfToken } = buildAuthCookies(req, result.token);
        sendJson(
          req,
          res,
          200,
          { user: result.user, message: result.message, csrf_token: csrfToken },
          { isAuthRoute: true, setCookies: cookies },
        );
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/auth/me`) {
        const { token } = extractSessionToken(req);
        const user = runtime.auth.getUserByToken(token);
        if (!user) {
          sendJson(req, res, 401, { detail: 'Not authenticated.' }, { isAuthRoute: true });
          return;
        }
        const cookies = parseCookies(req);
        const existingCsrf = cookies[CSRF_COOKIE_NAME];
        if (!existingCsrf) {
          const freshCsrf = crypto.randomBytes(24).toString('base64url');
          const secureFlag = isSecureRequest(req) ? '; Secure' : '';
          sendJson(
            req,
            res,
            200,
            { user, csrf_token: freshCsrf },
            {
              isAuthRoute: true,
              setCookies: [
                `${CSRF_COOKIE_NAME}=${encodeURIComponent(freshCsrf)}; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureFlag}`,
              ],
            },
          );
          return;
        }
        sendJson(req, res, 200, { user, csrf_token: existingCsrf }, { isAuthRoute: true });
        return;
      }

      if (req.method === 'GET' && pathname === `${prefix}/auth/sessions`) {
        const { token } = extractSessionToken(req);
        const sessions = runtime.auth.listSessions(token);
        sendJson(req, res, 200, { sessions }, { isAuthRoute: true });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith(`${prefix}/auth/sessions/`)) {
        assertValidOriginAndCsrf(req, true);
        const { token } = extractSessionToken(req);
        const sessionId = decodeURIComponent(pathname.slice(`${prefix}/auth/sessions/`.length));
        const revoked = runtime.auth.revokeSession(token, sessionId);
        if (!revoked) {
          sendJson(req, res, 404, { detail: 'Session not found.' }, { isAuthRoute: true });
          return;
        }
        sendJson(req, res, 200, { status: 'revoked', session_id: sessionId }, { isAuthRoute: true });
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/logout-all`) {
        assertValidOriginAndCsrf(req, true);
        const { token } = extractSessionToken(req);
        const revokedCount = runtime.auth.logoutOtherSessions(token);
        sendJson(
          req,
          res,
          200,
          { status: 'revoked_other_sessions', revoked_count: revokedCount },
          { isAuthRoute: true },
        );
        return;
      }

      if (req.method === 'POST' && pathname === `${prefix}/auth/logout`) {
        assertValidOriginAndCsrf(req, true);
        const { token } = extractSessionToken(req);
        runtime.auth.logout(token);
        sendJson(
          req,
          res,
          200,
          { status: 'logged_out' },
          { isAuthRoute: true, setCookies: clearAuthCookies(req) },
        );
        return;
      }

      sendJson(req, res, 404, { detail: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (err instanceof AuthError) {
        sendJson(
          req,
          res,
          err.statusCode,
          err.code ? { detail: err.message, code: err.code } : { detail: err.message },
          { isAuthRoute },
        );
        return;
      }
      if (err instanceof Error && err.message === 'RATE_LIMIT_EXCEEDED') {
        sendJson(req, res, 429, { detail: 'Rate limit exceeded. Please wait briefly before retrying.' }, { isAuthRoute });
        return;
      }
      sendJson(req, res, 500, {
        detail: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  });
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));

if (isEntrypoint) {
  const runtime = createRuntime();
  const server = createHttpServer(runtime);

  const timer = setInterval(() => {
    runtime.store.refresh({ mode: 'seed_snapshot', trigger: 'scheduled_24h' });
    runtime.orchestrator.refreshIndex();
  }, runtime.config.crawlIntervalHours * 3600_000);
  timer.unref();

  server.listen(runtime.config.port, '0.0.0.0', () => {
    console.log(
      JSON.stringify({
        event: 'au_compass_local_server_started',
        url: `http://localhost:${runtime.config.port}`,
        environment: runtime.config.appEnv,
        llm_provider: runtime.config.llmProvider,
        documents_indexed: runtime.store.listDocuments(false).length,
      }),
    );
  });
}
