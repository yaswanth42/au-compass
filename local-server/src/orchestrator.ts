import type { LocalServerConfig } from './config.js';
import {
  evaluateInputGuard,
  isAccountEscalationQuery,
  isPersonalizedAdviceQuery,
  SlidingWindowRateLimiter,
  validateOutputSafety,
} from './guardrails.js';
import { detectLanguage, normalizeForRetrieval } from './language.js';
import { HybridRetriever, queryStructuredFacts, type RetrievalHit } from './retriever.js';
import type { LocalKnowledgeAndSessionStore, SessionState } from './store.js';
import { estimateInteractionCostUsd, type MetricsCollector } from './telemetry.js';
import type {
  AssistantSectionBlock,
  ChatRequest,
  ChatResponse,
  QueryRoute,
  SourceCitation,
  StructuredFact,
  SupportedLanguage,
  VerificationSummary,
} from './types.js';

const FOLLOW_UP_PRONOUNS = /\b(it|its|that|this|those|them|same|iska|iski|iske|uska|uski|uske|isme)\b/i;
const GREETING_PAT =
  /^(?:hi+|hello+|hey+|hii+|namaste|namaskar|hola|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|kya\s+haal|kaise\s+ho)[!.,\s]*$/i;
const COURTESY_PAT =
  /^(?:thanks?|thank\s+you|thx|dhanyawad|shukriya|ok(?:ay)?|got\s+it|bye+|goodbye)[!.,\s]*$/i;
const OUT_OF_SCOPE_PATTERNS = [
  /\b(weather|forecast|cricket|ipl|movie|recipe|bitcoin|stock\s+tip|crypto|horoscope)\b/i,
  /\b(hdfc|icici|sbi|axis\s+bank|kotak)\s+(rate|charges|account|card)\b/i,
];
const COMPARISON_PAT = /\b(compare|difference|versus|vs|between|tulna|suitable\s+for\s+me)\b/i;
const FACT_PAT =
  /\b(fee|fees|charge|charges|tariff|minimum|limit|limits|rate|penalty|documents|kyc|required|shulk|kitna)\b/i;
const NUMERIC_TOKEN_RE = /(?:₹\s?\d[\d,]*(?:\.\d+)?|\b\d+(?:\.\d+)?%)/g;

function planQuery(normalized: string, rawQuery: string, session: SessionState): {
  route: QueryRoute;
  resolvedQuery: string;
  usedContext: boolean;
  isPersonalizedAdvice: boolean;
} {
  let resolved = normalized;
  let usedContext = false;

  if (
    session.lastTopicSummary &&
    (FOLLOW_UP_PRONOUNS.test(rawQuery) || rawQuery.trim().split(/\s+/).length <= 4)
  ) {
    const tags = session.lastProductTags.join(' ').replaceAll('_', ' ');
    resolved = `${normalized} ${session.lastTopicSummary} ${tags}`.trim();
    usedContext = true;
  }

  if (OUT_OF_SCOPE_PATTERNS.some((p) => p.test(rawQuery))) {
    return { route: 'refuse', resolvedQuery: resolved, usedContext, isPersonalizedAdvice: false };
  }
  if (isAccountEscalationQuery(rawQuery)) {
    return { route: 'escalate', resolvedQuery: resolved, usedContext, isPersonalizedAdvice: false };
  }
  const personalized = isPersonalizedAdviceQuery(rawQuery);
  if (COMPARISON_PAT.test(resolved) || personalized) {
    return { route: 'hybrid', resolvedQuery: resolved, usedContext, isPersonalizedAdvice: personalized };
  }
  if (FACT_PAT.test(resolved)) {
    return { route: 'facts', resolvedQuery: resolved, usedContext, isPersonalizedAdvice: false };
  }
  return { route: 'rag', resolvedQuery: resolved, usedContext, isPersonalizedAdvice: false };
}

const TERM_GLOSSARY: Array<{ pattern: RegExp; term: string; meaning: string }> = [
  {
    pattern: /\bAMB\b|Average Monthly Balance/i,
    term: 'AMB (Average Monthly Balance)',
    meaning: 'The average amount left in your account at the end of each day over a calendar month.',
  },
  {
    pattern: /\bAQB\b|Average Quarterly Balance/i,
    term: 'AQB (Average Quarterly Balance)',
    meaning: 'The average daily balance maintained across a 3-month quarter.',
  },
  {
    pattern: /\bOVD\b|Officially Valid Document/i,
    term: 'OVD (Officially Valid Document)',
    meaning: 'Government-approved ID/address proof like Aadhaar, Passport, Voter ID, or Driving Licence.',
  },
  {
    pattern: /\bvKYC\b|Video KYC/i,
    term: 'vKYC (Video KYC)',
    meaning: 'A live video verification call with an agent to complete KYC digitally without visiting a branch.',
  },
  {
    pattern: /\bMITC\b/i,
    term: 'MITC (Most Important Terms & Conditions)',
    meaning: 'A short official summary of a card or product’s fees, interest rates, and key rules.',
  },
  {
    pattern: /\bKFS\b|Key Fact Statement/i,
    term: 'KFS (Key Fact Statement)',
    meaning: 'A plain-summary sheet given before loan approval showing exact interest (APR), fees, and EMI terms.',
  },
  {
    pattern: /\bDICGC\b/i,
    term: 'DICGC Insurance',
    meaning: 'Government-backed deposit protection covering up to ₹5,00,000 per depositor per bank.',
  },
  {
    pattern: /\bNEFT\b|\bRTGS\b|\bIMPS\b/i,
    term: 'NEFT / RTGS / IMPS',
    meaning: 'Bank transfer modes: IMPS is instant, NEFT works in 24×7 half-hourly batches, and RTGS is instant for ₹2,00,000+.',
  },
  {
    pattern: /\bLTV\b/i,
    term: 'LTV (Loan-to-Value)',
    meaning: 'The maximum share of the gold or property value the bank can lend you.',
  },
  {
    pattern: /\bNACH\b/i,
    term: 'NACH Mandate',
    meaning: 'An auto-debit instruction that automatically pays recurring EMIs, SIPs, or bills.',
  },
  {
    pattern: /\bNRE\b|\bNRO\b/i,
    term: 'NRE vs NRO',
    meaning: 'NRE holds foreign earnings (tax-free in India, freely transferable abroad); NRO manages Indian income like rent.',
  },
];

function formatReadableDate(isoDate: string): string {
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed)) return isoDate;
  return new Date(parsed).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function cleanDocumentSummaryText(
  rawText: string,
  lang: SupportedLanguage,
): string {
  const markerIdx = rawText.indexOf('Hindi / Hinglish summary:');
  const englishPart = (markerIdx >= 0 ? rawText.slice(0, markerIdx) : rawText).trim();
  const hindiPart = markerIdx >= 0 ? rawText.slice(markerIdx + 'Hindi / Hinglish summary:'.length).trim() : '';

  if ((lang === 'HI' || lang === 'Hinglish') && hindiPart) {
    return hindiPart;
  }
  return englishPart;
}

function pickCleanSentences(
  text: string,
  maxSentences: number,
  excludeLowerSet?: Set<string>,
): string[] {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20);
  const picked: string[] = [];
  for (const s of sentences) {
    const norm = s.toLowerCase();
    if (excludeLowerSet?.has(norm)) continue;
    excludeLowerSet?.add(norm);
    picked.push(s);
    if (picked.length >= maxSentences) break;
  }
  return picked;
}

function extractPlainTerms(combinedText: string, lang: SupportedLanguage): string[] {
  const matches: string[] = [];
  for (const entry of TERM_GLOSSARY) {
    if (entry.pattern.test(combinedText)) {
      matches.push(
        lang === 'Hinglish'
          ? `${entry.term}: ${entry.meaning}`
          : `${entry.term} — ${entry.meaning}`,
      );
    }
    if (matches.length >= 4) break;
  }
  return matches;
}

function languageIntro(
  lang: SupportedLanguage,
  doc: RetrievalHit['document'],
  directLead: string,
  personalized: boolean,
): string {
  if (lang === 'HI') {
    const note = personalized
      ? ' (यह सामान्य उत्पाद जानकारी है, व्यक्तिगत सलाह नहीं।)'
      : '';
    return `${directLead}${note}`;
  }
  if (lang === 'Hinglish') {
    const note = personalized
      ? ' (Note: Yeh general product info hai, personalised advice nahi — apni zaroorat ke hisaab se options compare karein.)'
      : '';
    return `${directLead}${note}`;
  }
  const adviceNote = personalized
    ? ' This is general product guidance rather than personalised financial advice.'
    : '';
  return `${directLead}${adviceNote}`;
}

function defaultFollowUps(lang: SupportedLanguage, category: string): string[] {
  if (lang === 'HI') {
    return [
      'इसके लिए कौन से दस्तावेज़ (KYC) आवश्यक हैं?',
      'नवीनतम सेवा शुल्क (Schedule of Charges) कहाँ देखें?',
    ];
  }
  if (lang === 'Hinglish') {
    return [
      'Iske liye kaun-kaun se KYC documents chahiye?',
      'Latest service charges aur minimum balance rules kya hain?',
    ];
  }
  if (category.includes('Service')) {
    return [
      'What are the savings account minimum balance requirements?',
      'What documents are required to open an AU savings account?',
    ];
  }
  return [
    'Compare AU Zenith+ and AU LIT credit cards',
    'Where can I find the latest Schedule of Charges?',
  ];
}

export class LocalCompassOrchestrator {
  private readonly retriever = new HybridRetriever();
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly cache = new Map<string, ChatResponse>();

  constructor(
    private readonly config: LocalServerConfig,
    private readonly store: LocalKnowledgeAndSessionStore,
    private readonly metrics: MetricsCollector,
  ) {
    this.rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute);
    this.refreshIndex();
  }

  refreshIndex(): void {
    this.retriever.indexDocuments(this.store.listDocuments(false));
    this.cache.clear();
  }

  private async tryGenerateWithOllama(
    query: string,
    language: SupportedLanguage,
    hits: RetrievalHit[],
    facts: StructuredFact[],
  ): Promise<string | null> {
    if (this.config.llmProvider !== 'ollama') return null;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      const evidence = hits
        .slice(0, 3)
        .map(
          (h, i) =>
            `[DOC ${i + 1}] ${h.document.title} (${h.document.canonical_url}, effective ${h.document.effective_date}): ${h.document.clean_text.slice(0, 900)}`,
        )
        .join('\n');
      const factLines = facts
        .slice(0, 4)
        .map((f) => `- ${f.product_name} | ${f.metric_name}: ${f.metric_value} (${f.effective_date})`)
        .join('\n');

      const resp = await fetch(`${this.config.ollamaBaseUrl.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.config.ollamaModel,
          stream: false,
          options: { num_predict: this.config.maxOutputTokens, temperature: 0.1 },
          messages: [
            {
              role: 'system',
              content: `You are AU Compass for AU Small Finance Bank. Answer ONLY from the provided evidence and facts in ${language}. Never invent fees, rates, or perform transactions.`,
            },
            {
              role: 'user',
              content: `Question: ${query}\n\nEvidence:\n${evidence}\n\nFacts:\n${factLines || 'None'}`,
            },
          ],
        }),
      });
      clearTimeout(timeout);
      if (!resp.ok) return null;
      const data = (await resp.json()) as { message?: { content?: string } };
      return data.message?.content?.trim() || null;
    } catch {
      return null;
    }
  }

  private buildCitations(hits: RetrievalHit[]): SourceCitation[] {
    const seen = new Set<string>();
    const out: SourceCitation[] = [];
    for (const h of hits) {
      if (seen.has(h.document.canonical_url)) continue;
      seen.add(h.document.canonical_url);
      out.push({
        doc_id: h.document.doc_id,
        title: h.document.title,
        url: h.document.canonical_url,
        category: h.document.category,
        effective_date: h.document.effective_date,
        version: h.document.version,
        status: h.document.status,
        snippet: h.matchedSnippet,
        relevance_score: h.score,
      });
    }
    return out;
  }

  private verifyGrounding(
    plainText: string,
    hits: RetrievalHit[],
    facts: StructuredFact[],
    guardFlags: string[],
  ): VerificationSummary {
    if (hits.length === 0) {
      return {
        grounded: false,
        evidence_score: 0,
        claims_checked: 0,
        claims_supported: 0,
        has_conflict_warning: false,
        conflict_details: null,
        guardrail_flags: guardFlags,
      };
    }
    const corpus = [
      ...hits.map((h) => h.document.clean_text),
      ...facts.map((f) => `${f.metric_name} ${f.metric_value}`),
    ]
      .join(' ')
      .toLowerCase()
      .replaceAll(' ', '');

    const nums = plainText.match(NUMERIC_TOKEN_RE) ?? [];
    const supportedNums = nums.filter((n) =>
      corpus.includes(n.toLowerCase().replaceAll(' ', '')),
    ).length;

    const hitUrls = new Set(hits.map((h) => h.document.canonical_url));
    const matchedConflicts = this.store
      .listConflicts()
      .filter(
        (c) =>
          c.resolution_status === 'UNRESOLVED' &&
          c.source_urls.some((u) => hitUrls.has(u)),
      );

    return {
      grounded: hits[0].score > 0 && supportedNums === nums.length,
      evidence_score: hits[0].score,
      claims_checked: Math.max(1, nums.length + Math.min(hits.length, 2)),
      claims_supported: supportedNums + Math.min(hits.length, 2),
      has_conflict_warning: matchedConflicts.length > 0,
      conflict_details:
        matchedConflicts.length > 0
          ? matchedConflicts.map((c) => `${c.metric_name} (${c.values.join(' vs ')})`).join('; ')
          : null,
      guardrail_flags: guardFlags,
    };
  }

  async handleChat(req: ChatRequest, clientId = 'anonymous'): Promise<ChatResponse> {
    const startMs = performance.now();
    if (!this.rateLimiter.allow(clientId)) {
      throw new Error('RATE_LIMIT_EXCEEDED');
    }

    const conversationId = req.conversation_id?.trim() || 'default';
    const detectedLang = detectLanguage(req.query);
    const responseLang: SupportedLanguage =
      !req.preferred_language || req.preferred_language === 'AUTO'
        ? detectedLang
        : req.preferred_language;

    const guard = evaluateInputGuard(req.query);
    if (!guard.allowed) {
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, false);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: 'refuse',
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
        guardrailTriggered: true,
      });
      return {
        api_version: this.config.apiVersion,
        conversation_id: conversationId,
        decision: 'refuse',
        route: 'refuse',
        detected_language: detectedLang,
        response_language: responseLang,
        category: 'Security & Banking Safety',
        verification_label: 'Safety Guardrail Triggered',
        verification_note: 'Protected by AU Compass layered input guardrails.',
        blocks: [
          { type: 'paragraph', text: guard.reason ?? 'Request blocked by safety guardrails.' },
          {
            type: 'cards',
            items: [
              {
                id: 'safety-channel-card',
                title: 'Official AU Bank Secure Channels',
                category: 'Security',
                summary:
                  'Use authenticated channels for account-specific tasks or sensitive details.',
                highlights: [
                  { label: 'App / Web', value: 'AU 0101 App / NetBanking' },
                  { label: 'Support', value: 'https://www.au.bank.in/contact-us' },
                ],
              },
            ],
          },
        ],
        citations: [],
        follow_up_questions: defaultFollowUps(responseLang, ''),
        verification: {
          grounded: true,
          evidence_score: 1,
          claims_checked: 1,
          claims_supported: 1,
          has_conflict_warning: false,
          conflict_details: null,
          guardrail_flags: guard.flags,
        },
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: false,
      };
    }

    const trimmedRaw = guard.redactedQuery.trim();
    if (GREETING_PAT.test(trimmedRaw) || COURTESY_PAT.test(trimmedRaw)) {
      const isThanks = COURTESY_PAT.test(trimmedRaw);
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, false);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: 'answer',
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
      });

      const greetingText = isThanks
        ? responseLang === 'HI'
          ? 'आपका स्वागत है! यदि आपको AU Small Finance Bank के खातों, कार्ड, ऋण या सेवा शुल्क से जुड़ा कोई और प्रश्न पूछना हो तो बताएं।'
          : responseLang === 'Hinglish'
            ? 'Aapka swagat hai! Agar AU Bank accounts, cards, loans ya service charges ke baare me koi aur sawaal ho to poochhein.'
            : "You're welcome! Let me know if you have any other questions about AU Small Finance Bank accounts, cards, deposits, loans, or service charges."
        : responseLang === 'HI'
          ? 'नमस्ते! मैं AU Compass हूँ — AU Small Finance Bank की आधिकारिक सार्वजनिक जानकारी खोजने में आपकी मदद के लिए। आप बचत खाते, KYC दस्तावेज़, क्रेडिट/डेबिट कार्ड, FD, लोन या सेवा शुल्क के बारे में पूछ सकते हैं।'
          : responseLang === 'Hinglish'
            ? 'Namaste! Main AU Compass hoon — AU Small Finance Bank ki official public jaankari dhoondhne me aapki madad ke liye. Aap savings account, KYC documents, cards, FD, loans ya service charges ke baare me pooch sakte hain.'
            : 'Hello! I am AU Compass, your assistant for official AU Small Finance Bank public information. Ask me about savings or current accounts, KYC documents, credit/debit cards, fixed deposits, loans, or the latest Schedule of Charges.';

      return {
        api_version: this.config.apiVersion,
        conversation_id: conversationId,
        decision: 'answer',
        route: 'rag',
        detected_language: detectedLang,
        response_language: responseLang,
        category: 'Welcome & Assistance',
        verification_label: 'Conversational Assistant Ready',
        verification_note:
          'Answers only from approved AU Small Finance Bank public pages — never share OTPs, PINs, or account numbers.',
        blocks: [{ type: 'paragraph', text: greetingText }],
        citations: [],
        follow_up_questions: [
          'What documents are required to open an AU savings account?',
          'Compare AU Zenith+ and AU LIT credit cards',
          'Where can I find the latest Schedule of Charges?',
        ],
        verification: {
          grounded: true,
          evidence_score: 1,
          claims_checked: 1,
          claims_supported: 1,
          has_conflict_warning: false,
          conflict_details: null,
          guardrail_flags: [],
        },
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: false,
      };
    }

    const session = this.store.getSession(conversationId);
    const normalized = normalizeForRetrieval(guard.redactedQuery);
    const plan = planQuery(normalized, guard.redactedQuery, session);

    if (plan.route === 'escalate') {
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, false);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: 'escalate',
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
      });
      const text =
        responseLang === 'HI'
          ? 'यह अनुरोध आपके व्यक्तिगत खाते या किसी रुकी हुई प्रक्रिया से संबंधित है। कृपया सुरक्षित AU 0101 App, NetBanking, या आधिकारिक कस्टमर केयर (1800 1200 1200) से संपर्क करें।'
          : responseLang === 'Hinglish'
            ? 'Yeh request aapke account-specific status ya process se judi hai. Kripya secure AU 0101 App, NetBanking, ya official Customer Care (1800 1200 1200) par jaayein.'
            : 'This request requires account-level verification or human assistance, which cannot be performed safely in public conversational search. Please continue through an authenticated AU Bank channel or official Customer Care.';

      return {
        api_version: this.config.apiVersion,
        conversation_id: conversationId,
        decision: 'escalate',
        route: 'escalate',
        detected_language: detectedLang,
        response_language: responseLang,
        category: 'Support & Secure Channel Escalation',
        verification_label: 'Directed to Official Secure Banking Channel',
        verification_note:
          'Public assistant does not access customer accounts or execute transactions.',
        blocks: [
          { type: 'paragraph', text },
          {
            type: 'list',
            title: 'Official AU Bank Support Channels',
            items: [
              'AU 0101 App / NetBanking: https://www.au.bank.in',
              'Toll-Free Customer Care: 1800 1200 1200 / 1800 26 66677',
              'Customer Care Email: customercare@aubank.in',
              'Contact & Support Portal: https://www.au.bank.in/contact-us',
              'Raise a Complaint: https://www.au.bank.in/raise-a-complaint',
            ],
          },
        ],
        citations: [
          {
            doc_id: 'au-contact-support-v1',
            title: 'AU Bank — Customer Care, Support & Grievance Escalation',
            url: 'https://www.au.bank.in/contact-us',
            category: 'FAQs & support',
            effective_date: '2026-01-01',
            version: 1,
            status: 'CURRENT',
            snippet: '24/7 toll-free helpline and authenticated AU Bank support channels.',
            relevance_score: 1,
          },
          {
            doc_id: 'au-raise-complaint-v1',
            title: 'AU Bank — Raise a Complaint & Grievance Redressal Portal',
            url: 'https://www.au.bank.in/raise-a-complaint',
            category: 'FAQs & support',
            effective_date: '2026-01-01',
            version: 1,
            status: 'CURRENT',
            snippet: 'Official escalation portal and Nodal Officer grievance mechanism.',
            relevance_score: 0.95,
          },
        ],
        follow_up_questions: defaultFollowUps(responseLang, ''),
        verification: {
          grounded: true,
          evidence_score: 1,
          claims_checked: 1,
          claims_supported: 1,
          has_conflict_warning: false,
          conflict_details: null,
          guardrail_flags: [],
        },
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: false,
      };
    }

    if (plan.route === 'refuse') {
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, false);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: 'refuse',
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
      });
      return {
        api_version: this.config.apiVersion,
        conversation_id: conversationId,
        decision: 'refuse',
        route: 'refuse',
        detected_language: detectedLang,
        response_language: responseLang,
        category: 'Out of Scope',
        verification_label: 'Out-of-Scope Query Refused Safely',
        verification_note:
          'AU Compass answers only from approved AU Small Finance Bank public pages.',
        blocks: [
          {
            type: 'paragraph',
            text: 'I can only answer questions grounded in official AU Small Finance Bank public website pages (accounts, cards, deposits, fees, KYC, and support). I cannot answer unrelated external topics or competitor bank queries.',
          },
        ],
        citations: [],
        follow_up_questions: defaultFollowUps(responseLang, ''),
        verification: {
          grounded: true,
          evidence_score: 1,
          claims_checked: 1,
          claims_supported: 1,
          has_conflict_warning: false,
          conflict_details: null,
          guardrail_flags: [],
        },
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: false,
      };
    }

    const cacheKey = `${plan.resolvedQuery.toLowerCase()}::${responseLang}::${req.requested_date ?? 'current'}`;
    if (!plan.usedContext && this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey)!;
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, false);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: cached.decision,
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
        cacheHit: true,
      });
      return {
        ...cached,
        conversation_id: conversationId,
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: true,
      };
    }

    let hits: RetrievalHit[];
    if (req.requested_date) {
      const scopedDocs = this.store.listDocuments(false, req.requested_date);
      const scopedRetriever = new HybridRetriever();
      scopedRetriever.indexDocuments(scopedDocs);
      hits = scopedRetriever.search(plan.resolvedQuery, this.config.maxContextPassages);
    } else {
      hits = this.retriever.search(plan.resolvedQuery, this.config.maxContextPassages);
    }

    const facts = queryStructuredFacts(
      this.store.listFacts(),
      plan.resolvedQuery,
      req.requested_date,
    );

    if (hits.length === 0 || hits[0].score < this.config.minEvidenceScore) {
      const latencyMs = Number((performance.now() - startMs).toFixed(2));
      const costUsd = estimateInteractionCostUsd(this.config.llmProvider, 0, 0, true);
      this.metrics.record({
        latencyMs,
        language: responseLang,
        decision: 'clarify',
        costUsd,
        inputTokens: 0,
        outputTokens: 0,
      });
      return {
        api_version: this.config.apiVersion,
        conversation_id: conversationId,
        decision: 'clarify',
        route: 'clarify',
        detected_language: detectedLang,
        response_language: responseLang,
        category: 'Information Unavailable',
        verification_label: 'No Reliable Approved Source Found',
        verification_note:
          'AU Compass never guesses or invents product details when evidence is missing.',
        blocks: [
          {
            type: 'paragraph',
            text: "I could not find a reliable answer to that question in the currently indexed approved AU Bank pages. To avoid guessing rates, fees, or policy details, please verify directly on AU Bank's official website or contact Customer Care.",
          },
        ],
        citations: [
          {
            doc_id: 'au-contact-support-v1',
            title: 'AU Bank — Contact Us & Customer Support',
            url: 'https://www.au.bank.in/contact-us',
            category: 'FAQs & support',
            effective_date: '2026-01-01',
            version: 1,
            status: 'CURRENT',
            snippet: 'Official AU Bank support portal for unindexed or account-specific questions.',
            relevance_score: 0.5,
          },
        ],
        follow_up_questions: defaultFollowUps(responseLang, ''),
        verification: {
          grounded: true,
          evidence_score: 0,
          claims_checked: 1,
          claims_supported: 1,
          has_conflict_warning: false,
          conflict_details: null,
          guardrail_flags: [],
        },
        latency_ms: latencyMs,
        estimated_cost_usd: costUsd,
        cache_hit: false,
      };
    }

    const topDoc = hits[0].document;
    const preCheck = this.verifyGrounding('', hits, facts, []);
    const ollamaText = await this.tryGenerateWithOllama(
      guard.redactedQuery,
      responseLang,
      hits,
      facts,
    );
    const activeProvider = ollamaText ? 'ollama' : this.config.llmProvider;

    const usedSentences = new Set<string>();
    const topCleanText = cleanDocumentSummaryText(topDoc.clean_text, responseLang);
    const leadSentences = pickCleanSentences(topCleanText, 2, usedSentences);
    const directLead =
      leadSentences.join(' ') || cleanDocumentSummaryText(hits[0].matchedSnippet, responseLang);

    const blocks: AssistantSectionBlock[] = [
      {
        type: 'paragraph',
        text:
          ollamaText ??
          languageIntro(responseLang, topDoc, directLead, plan.isPersonalizedAdvice),
      },
    ];

    const keyTakeaways: string[] = [];
    for (const h of hits.slice(0, 3)) {
      const cleaned = cleanDocumentSummaryText(h.document.clean_text, responseLang);
      for (const sentence of pickCleanSentences(cleaned, 2, usedSentences)) {
        keyTakeaways.push(sentence);
        if (keyTakeaways.length >= 3) break;
      }
      if (keyTakeaways.length >= 3) break;
    }

    if (!ollamaText && keyTakeaways.length > 0) {
      blocks.push({
        type: 'heading',
        text:
          responseLang === 'HI'
            ? 'मुख्य बातें (सरल शब्दों में)'
            : responseLang === 'Hinglish'
              ? 'Zaroori Baatein (Aasaan Bhasha Me)'
              : 'Key Takeaways',
      });
      blocks.push({ type: 'list', ordered: false, items: keyTakeaways });
    }

    const hasTable =
      topDoc.tables.length > 0 || (plan.route === 'hybrid' && hits.length >= 2);

    if (topDoc.tables.length > 0) {
      const tbl = topDoc.tables[0];
      if (tbl.headers.length > 0 && tbl.rows.length > 0) {
        blocks.push({
          type: 'table',
          caption: tbl.caption ?? topDoc.title,
          headers: tbl.headers,
          rows: tbl.rows,
        });
      }
    } else if (plan.route === 'hybrid' && hits.length >= 2) {
      blocks.push({
        type: 'table',
        caption: 'Side-by-Side Comparison',
        headers: ['Topic / Product', 'Updated', 'Key Summary'],
        rows: hits.slice(0, 3).map((h) => [
          h.document.title.replace(/^AU (?:Small Finance )?Bank\s*[—-]\s*/i, ''),
          formatReadableDate(h.document.effective_date),
          pickCleanSentences(cleanDocumentSummaryText(h.document.clean_text, responseLang), 1)[0] ??
            cleanDocumentSummaryText(h.matchedSnippet, responseLang),
        ]),
      });
    }

    if (!hasTable && facts.length > 0) {
      blocks.push({
        type: 'cards',
        items: facts.slice(0, 2).map((f) => ({
          id: f.fact_id,
          title: `${f.product_name} — ${f.metric_name}`,
          category: `Updated ${formatReadableDate(f.effective_date)}`,
          summary: f.metric_value,
          highlights: f.conditions ? [{ label: 'Note', value: f.conditions }] : [],
        })),
      });
    }

    const glossarySourceText = [
      directLead,
      ...keyTakeaways,
      ...facts.slice(0, 3).map((f) => `${f.metric_name} ${f.metric_value}`),
    ].join(' ');
    const termExplanations = extractPlainTerms(glossarySourceText, responseLang);
    if (!ollamaText && termExplanations.length > 0) {
      blocks.push({
        type: 'heading',
        text:
          responseLang === 'HI'
            ? 'बैंकिंग शब्दों का सरल अर्थ'
            : responseLang === 'Hinglish'
              ? 'Banking Terms ka Simple Matlab'
              : 'Plain-Language Terms Explained',
      });
      blocks.push({ type: 'list', ordered: false, items: termExplanations });
    }

    if (req.attachment_names && req.attachment_names.length > 0) {
      blocks.push({
        type: 'paragraph',
        text: `Attachment note: ${req.attachment_names.join(', ')} — AU Compass answers strictly from approved public AU Bank pages and does not parse private customer documents in public chat.`,
      });
    }

    if (preCheck.has_conflict_warning) {
      blocks.push({
        type: 'paragraph',
        text: 'Notice: A newer tariff notice conflicts with an older schedule entry. Conflicting numbers are not mixed — please double-check the official Service Fees page before transacting.',
      });
    }

    const plainText = ollamaText
      ? ollamaText
      : [directLead, ...keyTakeaways, ...facts.slice(0, 2).map((f) => f.metric_value)].join(' ');
    const safeOut = validateOutputSafety(plainText);
    const verification = this.verifyGrounding(plainText, hits, facts, safeOut.flags);
    const citations = this.buildCitations(hits.slice(0, 3));
    const readableDate = formatReadableDate(topDoc.effective_date);

    session.lastCategory = topDoc.category;
    session.lastProductTags = [...topDoc.product_tags];
    session.lastTopicSummary = topDoc.title;
    session.turns.push({
      role: 'user',
      query: guard.redactedQuery,
      category: topDoc.category,
      productTags: [...topDoc.product_tags],
    });
    this.store.saveSession(session);

    const inputTokens = Math.max(1, req.query.split(/\s+/).length * 2 + plainText.split(/\s+/).length);
    const outputTokens = Math.max(1, plainText.split(/\s+/).length);
    const latencyMs = Number((performance.now() - startMs).toFixed(2));
    const costUsd = estimateInteractionCostUsd(
      activeProvider,
      inputTokens,
      outputTokens,
      true,
    );

    const response: ChatResponse = {
      api_version: this.config.apiVersion,
      conversation_id: conversationId,
      decision: 'answer',
      route: plan.route,
      detected_language: detectedLang,
      response_language: responseLang,
      category: topDoc.category,
      verification_label: verification.grounded
        ? `Verified · Updated ${readableDate}`
        : `Verify Official Schedule · Updated ${readableDate}`,
      verification_note:
        `Last updated on AU Bank official source: ${readableDate} (${topDoc.effective_date})` +
        (verification.has_conflict_warning
          ? ` · Conflict notice: ${verification.conflict_details}`
          : ''),
      blocks,
      citations,
      follow_up_questions: defaultFollowUps(responseLang, topDoc.category),
      verification,
      latency_ms: latencyMs,
      estimated_cost_usd: costUsd,
      cache_hit: false,
    };

    if (!plan.usedContext && this.cache.size < 256) {
      this.cache.set(cacheKey, response);
    }

    this.metrics.record({
      latencyMs,
      language: responseLang,
      decision: 'answer',
      costUsd,
      inputTokens,
      outputTokens,
    });

    return response;
  }
}
