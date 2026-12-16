import type { AiProviderMode } from "../types/config";

export interface ModelPricingRule {
  /** Price per 1,000,000 input tokens */
  inputPerMillion: number;
  /** Price per 1,000,000 output tokens (including thinking/reasoning tokens) */
  outputPerMillion: number;
}

export interface TokenUsageDelta {
  /** Local date YYYY-MM-DD (defaults to today in local timezone) */
  date?: string;
  providerMode: AiProviderMode;
  model: string;
  calls: number;
  inputTokens: number;
  /** Billable output tokens (visible output + thinking/reasoning tokens) */
  outputTokens: number;
  /** Subset of outputTokens spent on thinking/reasoning */
  thoughtTokens?: number;
  /** Cached input tokens (if reported by API) */
  cachedInputTokens?: number;
  totalTokens?: number;
  estimatedCalls?: number;
}

export interface DailyModelUsageBucket {
  date: string;
  providerMode: AiProviderMode;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  estimatedCalls: number;
  updatedAt: number;
}

export interface TokenUsageLedgerData {
  version: 1;
  currency: "$" | "¥";
  pricingByModel: Record<string, ModelPricingRule>;
  buckets: Record<string, DailyModelUsageBucket>;
  storagePath?: string;
}

export interface UsageTotalsSummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  estimatedCost: number | null;
  hasAnyPricedBucket: boolean;
}

const LOCAL_MIRROR_KEY = "wb_persistent_token_ledger_v1";

type PersistDeltaSink = (delta: Required<TokenUsageDelta>) => Promise<TokenUsageLedgerData | null>;

let persistDeltaSink: PersistDeltaSink | null = null;
const ledgerListeners = new Set<() => void>();

export function formatLocalDayKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const FORBIDDEN_LEDGER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function filterSafeRecord<T>(raw: unknown): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, T>)) {
    if (!k || FORBIDDEN_LEDGER_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function createEmptyLedger(): TokenUsageLedgerData {
  return {
    version: 1,
    currency: "$",
    pricingByModel: Object.create(null),
    buckets: Object.create(null),
  };
}

function loadLocalMirror(): TokenUsageLedgerData {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(LOCAL_MIRROR_KEY);
      if (raw) {
        const p = JSON.parse(raw) as Partial<TokenUsageLedgerData>;
        if (p && typeof p === "object") {
          return {
            version: 1,
            currency: p.currency === "¥" ? "¥" : "$",
            pricingByModel: filterSafeRecord<ModelPricingRule>(p.pricingByModel),
            buckets: filterSafeRecord<DailyModelUsageBucket>(p.buckets),
            storagePath: typeof p.storagePath === "string" ? p.storagePath : undefined,
          };
        }
      }
    }
  } catch {
    // ignore
  }
  return createEmptyLedger();
}

let memoryLedger: TokenUsageLedgerData = loadLocalMirror();

function saveLocalMirror(ledger: TokenUsageLedgerData): void {
  memoryLedger = ledger;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCAL_MIRROR_KEY, JSON.stringify(ledger));
    }
  } catch {
    // ignore storage errors
  }
}

function emitLedgerChanged(): void {
  for (const fn of ledgerListeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

export function subscribeTokenUsageLedger(listener: () => void): () => void {
  ledgerListeners.add(listener);
  return () => ledgerListeners.delete(listener);
}

export function registerTokenUsageDiskSink(sink: PersistDeltaSink | null): void {
  persistDeltaSink = sink;
}

export function getTokenUsageLedgerSnapshot(): TokenUsageLedgerData {
  return memoryLedger;
}

export function applyAuthoritativeDiskLedger(diskLedger: TokenUsageLedgerData): TokenUsageLedgerData {
  const mergedBuckets: Record<string, DailyModelUsageBucket> = {
    ...diskLedger.buckets,
  };
  // Preserve any local-only buckets if running offline prior to first disk sync
  for (const [k, localB] of Object.entries(memoryLedger.buckets)) {
    const diskB = mergedBuckets[k];
    if (!diskB) {
      mergedBuckets[k] = localB;
    } else if (localB.calls > diskB.calls) {
      mergedBuckets[k] = localB;
    }
  }
  const next: TokenUsageLedgerData = {
    version: 1,
    currency: diskLedger.currency === "¥" ? "¥" : "$",
    pricingByModel: {
      ...memoryLedger.pricingByModel,
      ...diskLedger.pricingByModel,
    },
    buckets: mergedBuckets,
    storagePath: diskLedger.storagePath || memoryLedger.storagePath,
  };
  saveLocalMirror(next);
  emitLedgerChanged();
  return next;
}

export function replaceTokenUsageLedger(nextLedger: TokenUsageLedgerData): void {
  saveLocalMirror({
    version: 1,
    currency: nextLedger.currency === "¥" ? "¥" : "$",
    pricingByModel: { ...(nextLedger.pricingByModel || {}) },
    buckets: { ...(nextLedger.buckets || {}) },
    storagePath: nextLedger.storagePath || memoryLedger.storagePath,
  });
  emitLedgerChanged();
}

export function resetInMemoryTokenUsageLedgerForTests(): void {
  saveLocalMirror(createEmptyLedger());
  emitLedgerChanged();
}

/**
 * Estimates fallback token count when a custom OpenAI-compatible server omits `usage` metadata.
 */
export function estimateTextTokensFallback(text: string): number {
  const s = String(text || "");
  if (!s) return 0;
  let cjkCount = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount += 1;
  }
  const otherChars = Math.max(0, s.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 1.15 + otherChars / 3.6));
}

export function recordTokenUsageEvent(delta: TokenUsageDelta): DailyModelUsageBucket {
  const date =
    delta.date && /^\d{4}-\d{2}-\d{2}$/.test(delta.date) ? delta.date : formatLocalDayKey();
  const providerMode: AiProviderMode =
    delta.providerMode === "openai_compatible" || delta.providerMode === "gemini_custom_url"
      ? delta.providerMode
      : "gemini_official";
  const model = (delta.model || "unknown").trim() || "unknown";
  const calls = Math.max(0, Math.trunc(delta.calls || 0));
  const inputTokens = Math.max(0, Math.trunc(delta.inputTokens || 0));
  const outputTokens = Math.max(0, Math.trunc(delta.outputTokens || 0));
  const thoughtTokens = Math.max(0, Math.trunc(delta.thoughtTokens || 0));
  const cachedInputTokens = Math.max(0, Math.trunc(delta.cachedInputTokens || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.trunc(delta.totalTokens || 0));
  const estimatedCalls = Math.max(0, Math.trunc(delta.estimatedCalls || 0));

  const key = `${date}::${providerMode}::${model}`;
  const prev = memoryLedger.buckets[key] ?? {
    date,
    providerMode,
    model,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    estimatedCalls: 0,
    updatedAt: 0,
  };

  const updatedBucket: DailyModelUsageBucket = {
    date,
    providerMode,
    model,
    calls: prev.calls + calls,
    inputTokens: prev.inputTokens + inputTokens,
    outputTokens: prev.outputTokens + outputTokens,
    thoughtTokens: prev.thoughtTokens + thoughtTokens,
    cachedInputTokens: prev.cachedInputTokens + cachedInputTokens,
    totalTokens: prev.totalTokens + totalTokens,
    estimatedCalls: prev.estimatedCalls + estimatedCalls,
    updatedAt: Date.now(),
  };

  const nextLedger: TokenUsageLedgerData = {
    ...memoryLedger,
    buckets: {
      ...memoryLedger.buckets,
      [key]: updatedBucket,
    },
  };
  saveLocalMirror(nextLedger);
  emitLedgerChanged();

  if (persistDeltaSink) {
    void persistDeltaSink({
      date,
      providerMode,
      model,
      calls,
      inputTokens,
      outputTokens,
      thoughtTokens,
      cachedInputTokens,
      totalTokens,
      estimatedCalls,
    })
      .then((diskRes) => {
        if (diskRes) {
          applyAuthoritativeDiskLedger(diskRes);
        }
      })
      .catch(() => {
        // Local mirror keeps exact count even if server is unreachable
      });
  }

  return updatedBucket;
}

export function resolvePricingForModel(
  ledger: TokenUsageLedgerData,
  model: string,
): ModelPricingRule | null {
  const exact = ledger.pricingByModel[model];
  if (exact) return exact;
  const lower = model.toLowerCase();
  for (const [k, rule] of Object.entries(ledger.pricingByModel)) {
    if (k !== "__default__" && k.toLowerCase() === lower) return rule;
  }
  return ledger.pricingByModel.__default__ ?? null;
}

export function computeBucketCost(
  bucket: Pick<DailyModelUsageBucket, "model" | "inputTokens" | "outputTokens">,
  ledger: TokenUsageLedgerData,
): number | null {
  const rule = resolvePricingForModel(ledger, bucket.model);
  if (!rule) return null;
  return (
    (bucket.inputTokens / 1_000_000) * rule.inputPerMillion +
    (bucket.outputTokens / 1_000_000) * rule.outputPerMillion
  );
}

export function summarizeBuckets(
  buckets: DailyModelUsageBucket[],
  ledger: TokenUsageLedgerData,
): UsageTotalsSummary {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  let cachedInputTokens = 0;
  let totalTokens = 0;
  let costSum = 0;
  let hasAnyPricedBucket = false;

  for (const b of buckets) {
    calls += b.calls;
    inputTokens += b.inputTokens;
    outputTokens += b.outputTokens;
    thoughtTokens += b.thoughtTokens;
    cachedInputTokens += b.cachedInputTokens;
    totalTokens += b.totalTokens;
    const c = computeBucketCost(b, ledger);
    if (c !== null) {
      hasAnyPricedBucket = true;
      costSum += c;
    }
  }

  return {
    calls,
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedInputTokens,
    totalTokens,
    estimatedCost: hasAnyPricedBucket ? costSum : null,
    hasAnyPricedBucket,
  };
}

export function getUsageOverviewSummaries(
  ledger: TokenUsageLedgerData = memoryLedger,
  now = new Date(),
): {
  todayKey: string;
  today: UsageTotalsSummary;
  last7Days: UsageTotalsSummary;
  last30Days: UsageTotalsSummary;
  allTime: UsageTotalsSummary;
  sortedBuckets: DailyModelUsageBucket[];
  dailyAggregated: Array<{
    date: string;
    summary: UsageTotalsSummary;
    models: string[];
  }>;
} {
  const todayKey = formatLocalDayKey(now);
  const d7 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  const d30 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
  const key7 = formatLocalDayKey(d7);
  const key30 = formatLocalDayKey(d30);

  const allBuckets = Object.values(ledger.buckets).filter((b) => b && b.calls > 0);
  allBuckets.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.model.localeCompare(b.model);
  });

  const todayList = allBuckets.filter((b) => b.date === todayKey);
  const list7 = allBuckets.filter((b) => b.date >= key7 && b.date <= todayKey);
  const list30 = allBuckets.filter((b) => b.date >= key30 && b.date <= todayKey);

  const byDayMap = new Map<string, DailyModelUsageBucket[]>();
  for (const b of allBuckets) {
    const arr = byDayMap.get(b.date) ?? [];
    arr.push(b);
    byDayMap.set(b.date, arr);
  }
  const dailyAggregated = [...byDayMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, list]) => ({
      date,
      summary: summarizeBuckets(list, ledger),
      models: [...new Set(list.map((x) => x.model))],
    }));

  return {
    todayKey,
    today: summarizeBuckets(todayList, ledger),
    last7Days: summarizeBuckets(list7, ledger),
    last30Days: summarizeBuckets(list30, ledger),
    allTime: summarizeBuckets(allBuckets, ledger),
    sortedBuckets: allBuckets,
    dailyAggregated,
  };
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return n.toLocaleString("en-US");
}

export function formatProviderLabel(mode: AiProviderMode): string {
  switch (mode) {
    case "openai_compatible":
      return "自定义 OpenAI 兼容";
    case "gemini_custom_url":
      return "自定义 Gemini 代理";
    default:
      return "Google 官方 Gemini";
  }
}

function csvEscape(val: string | number): string {
  let s = String(val ?? "");
  // Neutralize CSV formula injection (CWE-1236) for untrusted string values (e.g. custom model IDs)
  if (typeof val === "string" && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildTokenUsageCsv(ledger: TokenUsageLedgerData = memoryLedger): string {
  const { sortedBuckets } = getUsageOverviewSummaries(ledger);
  const header = [
    "日期",
    "接口类型",
    "模型名称",
    "请求次数",
    "输入Tokens",
    "输出计费Tokens(含思考)",
    "其中思考Tokens",
    "缓存输入Tokens",
    "合计Tokens",
    "输入单价(每百万)",
    "输出单价(每百万)",
    "币种",
    "预估费用",
  ];
  const lines = [header.map(csvEscape).join(",")];
  for (const b of sortedBuckets) {
    const rule = resolvePricingForModel(ledger, b.model);
    const cost = computeBucketCost(b, ledger);
    lines.push(
      [
        b.date,
        formatProviderLabel(b.providerMode),
        b.model,
        b.calls,
        b.inputTokens,
        b.outputTokens,
        b.thoughtTokens,
        b.cachedInputTokens,
        b.totalTokens,
        rule ? rule.inputPerMillion : "",
        rule ? rule.outputPerMillion : "",
        rule ? ledger.currency : "",
        cost !== null ? cost.toFixed(6) : "",
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  return `\uFEFF${lines.join("\r\n")}`;
}
