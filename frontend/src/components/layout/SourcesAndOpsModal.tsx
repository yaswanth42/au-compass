import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { getApiBaseUrl } from '../../services/apiChatResponseService';
import {
  TRUSTED_AU_BANK_SOURCES,
  type OfficialContentGroup,
} from '../../services/trustedSources';
import './SourcesAndOpsModal.css';

interface CrawlStatusDTO {
  job_id: string;
  status: string;
  last_successful_update: string | null;
  next_scheduled_refresh: string;
  urls_indexed: number;
  stale_documents: number;
  unresolved_conflicts: number;
}

interface OllamaDiagnosticsDTO {
  configured_mode: string;
  ollama_base_url: string;
  ollama_reachable: boolean;
  installed_models: string[];
  active_model: string | null;
  setup_hint: string | null;
}

interface AdminMetricsDTO {
  environment: string;
  llm_provider: string;
  ollama?: OllamaDiagnosticsDTO;
  config_version: string;
  documents_current: number;
  telemetry: {
    total_requests: number;
    p50_latency_ms: number;
    p95_latency_ms: number;
    avg_cost_per_interaction_usd: number;
    guardrail_blocks: number;
  };
}

export interface SourcesAndOpsModalProps {
  open: boolean;
  onClose: () => void;
}

const CONTENT_GROUPS: readonly OfficialContentGroup[] = [
  'Product pages',
  'Service fees & charges',
  'Notice board & regulatory updates',
  'FAQs & support',
  'Policies & disclosures',
];

const EMBED_SNIPPET = `<script src="https://cdn.example.com/au-compass-widget.umd.js"></script>
<script>
  window.AUCompass.init({
    apiBaseUrl: '${getApiBaseUrl()}',
    apiVersion: 'v1',
    placement: 'bottom-right',
    brandName: 'AU Compass',
    defaultLanguage: 'EN'
  });
</script>`;

export function SourcesAndOpsModal({ open, onClose }: SourcesAndOpsModalProps) {
  const [activeTab, setActiveTab] = useState<'sources' | 'ops' | 'embed'>('sources');
  const [crawlStatus, setCrawlStatus] = useState<CrawlStatusDTO | null>(null);
  const [metrics, setMetrics] = useState<AdminMetricsDTO | null>(null);
  const [backendOnline, setBackendOnline] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [copiedEmbed, setCopiedEmbed] = useState<boolean>(false);

  const loadBackendStatus = async () => {
    const base = getApiBaseUrl();
    try {
      const [crawlRes, metricsRes] = await Promise.all([
        fetch(`${base}/api/v1/admin/crawl/status`),
        fetch(`${base}/api/v1/admin/metrics`),
      ]);
      if (!crawlRes.ok || !metricsRes.ok) {
        setBackendOnline(false);
        return;
      }
      setCrawlStatus((await crawlRes.json()) as CrawlStatusDTO);
      setMetrics((await metricsRes.json()) as AdminMetricsDTO);
      setBackendOnline(true);
    } catch {
      setBackendOnline(false);
    }
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    void loadBackendStatus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/v1/admin/crawl/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Token': 'local-admin-dev-token',
        },
        body: JSON.stringify({ mode: 'seed_snapshot' }),
      });
      if (res.ok) {
        setCrawlStatus((await res.json()) as CrawlStatusDTO);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleCopyEmbed = async () => {
    try {
      await navigator.clipboard.writeText(EMBED_SNIPPET);
      setCopiedEmbed(true);
      window.setTimeout(() => setCopiedEmbed(false), 2000);
    } catch {
      setCopiedEmbed(false);
    }
  };

  return (
    <div
      className="ops-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ops-modal-title"
      onClick={onClose}
    >
      <div className="ops-modal" onClick={(e) => e.stopPropagation()}>
        <header className="ops-modal__header">
          <div className="ops-modal__title-wrap">
            <ShieldCheck size={18} strokeWidth={2.2} aria-hidden="true" />
            <h2 id="ops-modal-title" className="ops-modal__title">
              AU Compass — Trusted Sources &amp; System Control
            </h2>
          </div>
          <button
            type="button"
            className="ops-modal__close"
            aria-label="Close modal"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="ops-modal__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'sources'}
            className={`ops-modal__tab${activeTab === 'sources' ? ' ops-modal__tab--active' : ''}`}
            onClick={() => setActiveTab('sources')}
          >
            Trusted AU Bank Sources
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ops'}
            className={`ops-modal__tab${activeTab === 'ops' ? ' ops-modal__tab--active' : ''}`}
            onClick={() => setActiveTab('ops')}
          >
            Crawl &amp; Observability
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'embed'}
            className={`ops-modal__tab${activeTab === 'embed' ? ' ops-modal__tab--active' : ''}`}
            onClick={() => setActiveTab('embed')}
          >
            Embed Widget
          </button>
        </div>

        <div className="ops-modal__body">
          {activeTab === 'sources' ? (
            <div className="ops-modal__sources">
              <p className="ops-modal__intro">
                AU Compass only indexes and cites approved public pages from{' '}
                <a
                  href="https://www.au.bank.in"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  https://www.au.bank.in
                </a>
                . Browse the verified source directory below:
              </p>
              {CONTENT_GROUPS.map((group) => {
                const entries = TRUSTED_AU_BANK_SOURCES.filter(
                  (s) => s.group === group,
                );
                return (
                  <section key={group} className="ops-modal__group">
                    <h3 className="ops-modal__group-title">{group}</h3>
                    <div className="ops-modal__source-grid">
                      {entries.map((entry) => (
                        <a
                          key={entry.id}
                          href={entry.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ops-modal__source-card"
                        >
                          <div className="ops-modal__source-head">
                            <strong>{entry.title}</strong>
                            <ExternalLink size={13} aria-hidden="true" />
                          </div>
                          <span className="ops-modal__source-url">{entry.url}</span>
                          <span className="ops-modal__source-desc">
                            {entry.description}
                          </span>
                        </a>
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          ) : null}

          {activeTab === 'ops' ? (
            <div className="ops-modal__ops">
              <div className="ops-modal__status-row">
                <span
                  className={`ops-modal__pill${backendOnline ? ' ops-modal__pill--ok' : ''}`}
                >
                  <Database size={13} aria-hidden="true" />
                  {backendOnline
                    ? `FastAPI Backend Online (${metrics?.environment ?? 'local'} · ${metrics?.llm_provider ?? 'local_grounded'})`
                    : `FastAPI Backend Offline (${getApiBaseUrl()}) — Running in Client Fallback Mode`}
                </span>
                {backendOnline ? (
                  <button
                    type="button"
                    className="ops-modal__refresh-btn"
                    disabled={refreshing}
                    onClick={() => void handleManualRefresh()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>{refreshing ? 'Refreshing...' : 'Trigger Refresh'}</span>
                  </button>
                ) : null}
              </div>

              {backendOnline && metrics?.ollama ? (
                <p className="ops-modal__intro">
                  <strong>Ollama Local LLM:</strong>{' '}
                  {metrics.ollama.ollama_reachable && metrics.ollama.active_model
                    ? `Connected (${metrics.ollama.active_model} at ${metrics.ollama.ollama_base_url})`
                    : metrics.ollama.setup_hint ?? 'Using local grounded engine.'}
                </p>
              ) : null}

              {backendOnline && crawlStatus && metrics ? (
                <div className="ops-modal__kpi-grid">
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">Crawl Status</span>
                    <strong>{crawlStatus.status}</strong>
                  </div>
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">Indexed Pages</span>
                    <strong>{crawlStatus.urls_indexed}</strong>
                  </div>
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">Active Conflicts</span>
                    <strong>{crawlStatus.unresolved_conflicts}</strong>
                  </div>
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">p50 / p95 Latency</span>
                    <strong>
                      {metrics.telemetry.p50_latency_ms}ms / {metrics.telemetry.p95_latency_ms}ms
                    </strong>
                  </div>
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">Avg Cost / Query</span>
                    <strong>
                      ${metrics.telemetry.avg_cost_per_interaction_usd.toFixed(6)}
                    </strong>
                  </div>
                  <div className="ops-modal__kpi">
                    <span className="ops-modal__kpi-label">Guardrail Blocks</span>
                    <strong>{metrics.telemetry.guardrail_blocks}</strong>
                  </div>
                </div>
              ) : (
                <p className="ops-modal__intro">
                  Start the backend (`uvicorn app.main:app --port 8000` or `docker compose up`) to
                  inspect live crawl runs, trigger manual 24h sitemap refreshes, and monitor real-time
                  latency &amp; cost-per-interaction metrics.
                </p>
              )}
            </div>
          ) : null}

          {activeTab === 'embed' ? (
            <div className="ops-modal__embed">
              <p className="ops-modal__intro">
                Embed AU Compass into any AU Bank web page via the Shadow DOM Web Component
                (`widget/` package) using a lightweight script snippet or npm import:
              </p>
              <pre className="ops-modal__code">
                <code>{EMBED_SNIPPET}</code>
              </pre>
              <button
                type="button"
                className="ops-modal__refresh-btn"
                onClick={() => void handleCopyEmbed()}
              >
                {copiedEmbed ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedEmbed ? 'Copied Snippet' : 'Copy Embed Snippet'}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
