import type { GeminiKeyTier } from "../types/config";

export const DAILY_KEY_QUOTA_LIMIT = 500;

/**
 * Returns true if the model has `0 / 0 / 0` quota on Google AI Studio Free Tier
 * and therefore strictly requires a Paid/Billed API key:
 * - `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-neon`
 * - `gemini-3.1-pro*`, `gemini-3-pro*`, `gemini-2.5-pro*`
 * - `gemini-2-flash*` / `gemini-2.0-*`
 */
export function isPaidOnlyGeminiModel(modelId?: string): boolean {
  if (!modelId) return false;
  const low = modelId.trim().toLowerCase();
  if (!low) return false;
  if (/^gemini-4-(?:argon|carbon|neon)(?:-|$)/.test(low)) return true;
  if (/(?:^|-)pro(?:-|$)/.test(low) && /^gemini-/.test(low)) return true;
  if (/^gemini-2(?:\.0)?-flash/.test(low)) return true;
  return false;
}

/**
 * Returns the exact Google AI Studio Free-tier daily request quota (RPD) per key
 * calibrated from the real Google AI Studio Rate Limit Dashboard:
 * - Paid-only models (`gemini-4-argon/carbon/neon`, `*-pro*`): 0 RPD on Free tier
 * - `gemma-4-31b*` / `gemma-4-26b*`: 14,400 RPD (30 RPM / 16K TPM)
 * - `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`: 500 RPD (15 RPM / 250K TPM)
 * - `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3-flash*`, `gemini-2.5-flash*` (incl. `2.5-flash-lite`): 20 RPD (5~10 RPM / 250K TPM)
 */
export function resolveModelFreeDailyQuota(modelId?: string): number {
  if (!modelId) return DAILY_KEY_QUOTA_LIMIT;
  const low = modelId.trim().toLowerCase();
  if (!low) return DAILY_KEY_QUOTA_LIMIT;
  if (isPaidOnlyGeminiModel(low)) {
    return 0;
  }
  if (/^gemma-4-/.test(low)) {
    return 14400;
  }
  if (/^gemini-3\.[15]-flash-lite/.test(low)) {
    return 500;
  }
  return 20;
}

/**
 * Human-readable Free-tier rate badge (`RPD + RPM/TPM`) for model dropdowns and quota hints.
 */
export function resolveModelFreeRateBadge(modelId?: string): string {
  const low = (modelId || "").trim().toLowerCase();
  if (!low) return "免费 20次/天";
  if (isPaidOnlyGeminiModel(low)) return "仅限付费 Key · 免费 0次";
  if (/^gemma-4-/.test(low)) return "免费 14,400次/天 · 30 RPM · 16K TPM";
  if (/^gemini-3\.[15]-flash-lite/.test(low)) return "免费高额 500次/天 · 15 RPM";
  if (/^gemini-2\.5-flash-lite/.test(low)) return "免费 20次/天 · 10 RPM";
  if (/^gemini-4-hydrogen/.test(low)) return "免费 20次/天 · 5 RPM · 深度思考 High/XHigh";
  return "免费 20次/天 · 5 RPM";
}

/**
 * Returns the optimal subtitle items per AI batch balancing holistic context, deep thinking, TPM, and daily RPD:
 * - `gemma-4-*` (16K TPM cap): 18 rows/batch so input+output stays safely under 16K TPM
 * - `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` (500 RPD): 20 rows/batch
 * - Paid-only models (`argon`, `carbon`, `neon`, `pro`): 35 rows/batch
 * - 20 RPD Free models (`gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3-flash`, `gemini-2.5-flash*`):
 *   50 rows/batch on Free Keys (~3-4 calls per episode!) or 35 rows/batch on Paid Keys
 */
export function resolveModelOptimalBatchSize(modelId?: string, hasPaidKey = false): number {
  const low = (modelId || "").trim().toLowerCase();
  if (/^gemma-4-/.test(low)) {
    return 18;
  }
  if (/^gemini-3\.[15]-flash-lite/.test(low)) {
    return 20;
  }
  if (isPaidOnlyGeminiModel(low)) {
    return 35;
  }
  return hasPaidKey ? 35 : 50;
}

const STORAGE_KEY = "wb_gemini_daily_key_usage_v2";
const TIER_PREFS_STORAGE_KEY = "wb_gemini_key_tier_prefs_v1";

export type KeyHealthStatus =
  | "untested"
  | "ok"
  | "rate_limited"
  | "quota_full"
  | "invalid"
  | "error";

export interface PerKeyModelDailyUsage {
  calls: number;
  success: number;
  quotaFull?: boolean;
  lastError?: string;
}

export interface PerKeyDailyRecord {
  callsToday: number;
  successToday: number;
  /** Independent per-model daily quota ledger (matching Google AI Studio's per-model RPD limits) */
  byModel?: Record<string, PerKeyModelDailyUsage>;
  lastStatus: KeyHealthStatus;
  lastError?: string;
  lastLatencyMs?: number;
  updatedAt: number;
}

interface PersistedDailyUsage {
  day: string;
  byFingerprint: Record<string, PerKeyDailyRecord>;
}

export interface KeyUsageView {
  fingerprint: string;
  tierPref: GeminiKeyTier;
  effectiveTier: "paid" | "free";
  callsToday: number;
  successToday: number;
  limit: number;
  remaining: number;
  lastStatus: KeyHealthStatus;
  lastError?: string;
  lastLatencyMs?: number;
}

function getLocalDayString(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Non-reversible 53-bit dual-hash fingerprint so plaintext API keys are NEVER stored in localStorage.
 */
export function keyFingerprint(rawKey: string): string {
  const str = rawKey.trim();
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `k_${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

let memoryTierPrefs: Record<string, GeminiKeyTier> = {};

function loadTierPrefs(): Record<string, GeminiKeyTier> {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(TIER_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, GeminiKeyTier>;
        if (parsed && typeof parsed === "object") {
          memoryTierPrefs = parsed;
          return parsed;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return memoryTierPrefs;
}

function saveTierPrefs(prefs: Record<string, GeminiKeyTier>): void {
  memoryTierPrefs = prefs;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(TIER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // ignore storage errors
  }
}

export function getKeyTierPref(apiKey: string): GeminiKeyTier {
  const prefs = loadTierPrefs();
  const val = prefs[keyFingerprint(apiKey)];
  return val === "paid" || val === "free" ? val : "auto";
}

export function setKeyTierPref(apiKey: string, tier: GeminiKeyTier): void {
  const prefs = { ...loadTierPrefs() };
  const fp = keyFingerprint(apiKey);
  if (tier === "auto") {
    delete prefs[fp];
  } else {
    prefs[fp] = tier;
  }
  saveTierPrefs(prefs);
}

export function setBatchKeyTierPrefs(apiKeys: string[], tier: GeminiKeyTier): void {
  const prefs = { ...loadTierPrefs() };
  for (const k of apiKeys) {
    const trimmed = k.trim();
    if (!trimmed) continue;
    const fp = keyFingerprint(trimmed);
    if (tier === "auto") {
      delete prefs[fp];
    } else {
      prefs[fp] = tier;
    }
  }
  saveTierPrefs(prefs);
}

export function resolveEffectiveKeyTier(
  apiKey: string,
  paidUnlimited = false,
  explicitTier?: GeminiKeyTier,
): "paid" | "free" {
  const pref = explicitTier && explicitTier !== "auto" ? explicitTier : getKeyTierPref(apiKey);
  if (pref === "paid") return "paid";
  if (pref === "free") return "free";
  // Note: 2026 Google AI Studio issues `AQ....` keys for BOTH Free and Paid projects,
  // so unlabelled keys follow `paidUnlimited` unless explicitly marked paid/free.
  return paidUnlimited ? "paid" : "free";
}

let memoryFallback: PersistedDailyUsage = {
  day: getLocalDayString(),
  byFingerprint: {},
};

function loadStore(): PersistedDailyUsage {
  const today = getLocalDayString();
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedDailyUsage;
        if (parsed && parsed.day === today && parsed.byFingerprint) {
          memoryFallback = parsed;
          return parsed;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  if (memoryFallback.day !== today) {
    memoryFallback = { day: today, byFingerprint: {} };
    saveStore(memoryFallback);
  }
  return memoryFallback;
}

function saveStore(data: PersistedDailyUsage): void {
  memoryFallback = data;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    }
  } catch {
    // ignore storage errors
  }
}

function normalizeModelKey(modelId?: string): string {
  return (modelId || "").trim().toLowerCase();
}

function ensureRecord(data: PersistedDailyUsage, fp: string): PerKeyDailyRecord {
  if (!data.byFingerprint[fp]) {
    data.byFingerprint[fp] = {
      callsToday: 0,
      successToday: 0,
      byModel: {},
      lastStatus: "untested",
      updatedAt: Date.now(),
    };
  }
  if (!data.byFingerprint[fp].byModel) {
    data.byFingerprint[fp].byModel = {};
  }
  return data.byFingerprint[fp];
}

function ensureModelBucket(rec: PerKeyDailyRecord, modelKey: string): PerKeyModelDailyUsage {
  if (!rec.byModel) rec.byModel = {};
  if (!rec.byModel[modelKey]) {
    rec.byModel[modelKey] = { calls: 0, success: 0 };
  }
  return rec.byModel[modelKey];
}

export function recordKeyCallSuccess(
  apiKey: string,
  latencyMs?: number,
  paidUnlimited = false,
  explicitTier?: GeminiKeyTier,
  modelId?: string,
): void {
  const isPaid = resolveEffectiveKeyTier(apiKey, paidUnlimited, explicitTier) === "paid";
  const quotaLimit = resolveModelFreeDailyQuota(modelId);
  const mKey = normalizeModelKey(modelId);
  const data = loadStore();
  const rec = ensureRecord(data, keyFingerprint(apiKey));
  rec.callsToday += 1;
  rec.successToday += 1;
  if (mKey) {
    const bucket = ensureModelBucket(rec, mKey);
    bucket.calls += 1;
    bucket.success += 1;
    bucket.lastError = undefined;
    if (!isPaid && quotaLimit > 0 && bucket.calls >= quotaLimit) {
      bucket.quotaFull = true;
    }
    rec.lastStatus = !isPaid && bucket.quotaFull ? "quota_full" : "ok";
  } else {
    rec.lastStatus = !isPaid && quotaLimit > 0 && rec.callsToday >= quotaLimit ? "quota_full" : "ok";
  }
  rec.lastError = undefined;
  if (latencyMs !== undefined) rec.lastLatencyMs = Math.max(1, Math.round(latencyMs));
  rec.updatedAt = Date.now();
  saveStore(data);
}

/**
 * Records a lightweight health-check ping without consuming the user's 20/day flagship model quota counter.
 */
export function recordKeyHealthPingSuccess(apiKey: string, latencyMs?: number): void {
  const data = loadStore();
  const rec = ensureRecord(data, keyFingerprint(apiKey));
  if (rec.lastStatus !== "quota_full") {
    rec.lastStatus = "ok";
  }
  rec.lastError = undefined;
  if (latencyMs !== undefined) rec.lastLatencyMs = Math.max(1, Math.round(latencyMs));
  rec.updatedAt = Date.now();
  saveStore(data);
}

export interface Gemini429Classification {
  isDailyExhausted: boolean;
  isZeroQuota: boolean;
  retryAfterText?: string;
  retryAfterSeconds?: number;
}

/**
 * Classifies Google Gemini HTTP 429 payloads using the FULL error message
 * (Google's boilerplate docs preamble is ~260 chars, so truncating before matching
 * hides `free_tier_requests`, `requests per day`, `limit: 0`, and `Please retry in 22h...`).
 */
export function classifyGemini429Error(errorDetail: string): Gemini429Classification {
  const full = errorDetail || "";
  const retryMatch = /Please retry in\s+([0-9]+h[0-9]+m|[0-9]+m[0-9]+(?:\.[0-9]+)?s|[0-9]+(?:\.[0-9]+)?s)/i.exec(
    full,
  );
  const retryAfterText = retryMatch?.[1];
  let retryAfterSeconds: number | undefined;
  let retryWaitIsHours = false;
  if (retryAfterText) {
    const hMatch = /^(\d+)h(\d+)m/i.exec(retryAfterText);
    const mMatch = /^(\d+)m(\d+(?:\.\d+)?)s/i.exec(retryAfterText);
    const sMatch = /^(\d+(?:\.\d+)?)s$/i.exec(retryAfterText);
    if (hMatch) {
      retryWaitIsHours = Number(hMatch[1]) >= 1;
      retryAfterSeconds = Number(hMatch[1]) * 3600 + Number(hMatch[2]) * 60;
    } else if (mMatch) {
      retryAfterSeconds = Number(mMatch[1]) * 60 + Math.ceil(Number(mMatch[2]));
    } else if (sMatch) {
      retryAfterSeconds = Math.ceil(Number(sMatch[1]));
    }
  }

  const isZeroQuota = /limit:\s*0\b/i.test(full);
  const isDailyExhausted =
    isZeroQuota ||
    retryWaitIsHours ||
    /per\s*day|daily|requests\s+per\s+day|GenerateRequestsPerDay|free_tier_requests/i.test(full);

  return {
    isDailyExhausted,
    isZeroQuota,
    retryAfterText,
    retryAfterSeconds,
  };
}

export function recordKeyCallFailure(
  apiKey: string,
  httpStatus: number | undefined,
  errorDetail: string,
  paidUnlimited = false,
  explicitTier?: GeminiKeyTier,
  modelId?: string,
): void {
  const isPaid = resolveEffectiveKeyTier(apiKey, paidUnlimited, explicitTier) === "paid";
  const quotaLimit = resolveModelFreeDailyQuota(modelId);
  const mKey = normalizeModelKey(modelId);
  const data = loadStore();
  const rec = ensureRecord(data, keyFingerprint(apiKey));
  rec.updatedAt = Date.now();
  const fullErr = errorDetail || "";
  const shortErr = fullErr.slice(0, 160);

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    /API_KEY_INVALID|API key not valid|requires billing/i.test(fullErr)
  ) {
    rec.lastStatus = "invalid";
    rec.lastError = /requires billing/i.test(fullErr)
      ? "HTTP 403 未开启结算（该密钥需绑卡，或更换 Google AI Studio 密钥）"
      : `HTTP ${httpStatus || 403} 密钥无效或无权限`;
  } else if (httpStatus === 429) {
    const bucket = mKey ? ensureModelBucket(rec, mKey) : null;
    const currentModelCalls = bucket ? bucket.calls : rec.callsToday;
    const cls = classifyGemini429Error(fullErr);
    const isDailyExhausted =
      cls.isDailyExhausted || (!isPaid && quotaLimit > 0 && currentModelCalls >= quotaLimit);
    const retrySuffix = cls.retryAfterText ? `，约 ${cls.retryAfterText} 后重置` : "";
    if (isDailyExhausted) {
      if (bucket) {
        bucket.quotaFull = true;
        if (quotaLimit > 0 && bucket.calls < quotaLimit) bucket.calls = quotaLimit;
        bucket.lastError = cls.isZeroQuota
          ? `HTTP 429 该模型免费层限额为 0（仅限付费 Key）`
          : `HTTP 429 该模型今日免费配额已满 (${quotaLimit}次/天${retrySuffix})`;
      } else if (quotaLimit > 0 && rec.callsToday < quotaLimit) {
        rec.callsToday = quotaLimit;
      }
    }
    rec.lastStatus = isDailyExhausted ? "quota_full" : "rate_limited";
    rec.lastError = isDailyExhausted
      ? cls.isZeroQuota
        ? `HTTP 429 模型 ${mKey || "当前"} 免费层额度为 0（需绑卡付费 Key）`
        : `HTTP 429 模型 ${mKey || "当前"} 今日配额已满${retrySuffix}（自动跳过该 Key，不浪费重试）`
      : `HTTP 429 每分钟请求/Token 达限${cls.retryAfterText ? `（建议等待 ${cls.retryAfterText}）` : ""}（自动轮换冷却中，不扣每日次数）`;
  } else {
    // 503/504/network congestion is rejected before generation and does NOT consume local RPD counter
    rec.lastStatus = "error";
    rec.lastError = httpStatus ? `HTTP ${httpStatus}: ${shortErr}` : shortErr || "网络或服务异常";
  }
  saveStore(data);
}

export function isKeyOverDailyLimit(
  apiKey: string,
  paidUnlimited = false,
  explicitTier?: GeminiKeyTier,
  modelId?: string,
): boolean {
  const isPaid = resolveEffectiveKeyTier(apiKey, paidUnlimited, explicitTier) === "paid";
  const quotaLimit = resolveModelFreeDailyQuota(modelId);
  const mKey = normalizeModelKey(modelId);
  if (!isPaid && quotaLimit <= 0) {
    return true;
  }
  const data = loadStore();
  const rec = data.byFingerprint[keyFingerprint(apiKey)];
  if (!rec) return false;
  if (isPaid) {
    if (mKey) {
      return Boolean(rec.byModel?.[mKey]?.quotaFull);
    }
    return (
      rec.lastStatus === "quota_full" &&
      Boolean(rec.lastError && /HTTP 429.*配额已满|per\s*day|daily/i.test(rec.lastError))
    );
  }
  if (mKey) {
    const bucket = rec.byModel?.[mKey];
    if (!bucket) return false;
    return bucket.calls >= quotaLimit || Boolean(bucket.quotaFull);
  }
  return rec.callsToday >= quotaLimit || rec.lastStatus === "quota_full";
}

export function getKeyUsageView(
  apiKey: string,
  paidUnlimited = false,
  explicitTier?: GeminiKeyTier,
  modelId?: string,
): KeyUsageView {
  const tierPref = explicitTier ?? getKeyTierPref(apiKey);
  const effectiveTier = resolveEffectiveKeyTier(apiKey, paidUnlimited, tierPref);
  const isPaid = effectiveTier === "paid";
  const quotaLimit = resolveModelFreeDailyQuota(modelId);
  const mKey = normalizeModelKey(modelId);
  const data = loadStore();
  const fp = keyFingerprint(apiKey);
  const rec = data.byFingerprint[fp];
  const bucket = mKey ? rec?.byModel?.[mKey] : undefined;
  const callsToday = mKey ? (bucket?.calls ?? 0) : (rec?.callsToday ?? 0);
  const successToday = mKey ? (bucket?.success ?? 0) : (rec?.successToday ?? 0);
  let lastStatus: KeyHealthStatus = rec?.lastStatus ?? "untested";

  if (mKey && rec && lastStatus !== "invalid") {
    if (!isPaid && quotaLimit > 0 && (callsToday >= quotaLimit || bucket?.quotaFull)) {
      lastStatus = "quota_full";
    } else if (lastStatus === "quota_full" && !bucket?.quotaFull && callsToday < quotaLimit) {
      // Key hit quota on a DIFFERENT model, NOT on `mKey` -> still healthy & available on `mKey`!
      lastStatus = rec.successToday > 0 ? "ok" : "untested";
    }
  } else if (
    isPaid &&
    lastStatus === "quota_full" &&
    !(rec?.lastError && /HTTP 429.*配额已满|per\s*day|daily/i.test(rec.lastError))
  ) {
    lastStatus = "ok";
  } else if (!isPaid && quotaLimit > 0 && callsToday >= quotaLimit && lastStatus !== "invalid") {
    lastStatus = "quota_full";
  }
  return {
    fingerprint: fp,
    tierPref,
    effectiveTier,
    callsToday,
    successToday,
    limit: quotaLimit,
    remaining: isPaid ? 999999 : quotaLimit <= 0 ? 0 : Math.max(0, quotaLimit - callsToday),
    lastStatus,
    lastError: lastStatus === "quota_full" ? (bucket?.lastError || rec?.lastError) : (lastStatus === "ok" || lastStatus === "untested" ? undefined : rec?.lastError),
    lastLatencyMs: rec?.lastLatencyMs,
  };
}

export function getTotalTodayCallsSummary(
  keyCount: number,
  activeKeys?: string[],
  paidUnlimited = false,
  modelId?: string,
): {
  totalCallsToday: number;
  totalCapacity: number;
  perKeyQuota: number;
  day: string;
  paidUnlimited: boolean;
  paidKeyCount: number;
  freeKeyCount: number;
  freeCallsToday: number;
  freeCapacity: number;
} {
  const quotaLimit = resolveModelFreeDailyQuota(modelId);
  const mKey = normalizeModelKey(modelId);
  const data = loadStore();
  let paidKeyCount = 0;
  let freeKeyCount = 0;
  let freeCallsToday = 0;

  const getCallsForKey = (rec?: PerKeyDailyRecord): number => {
    if (!rec) return 0;
    return mKey ? (rec.byModel?.[mKey]?.calls ?? 0) : (rec.callsToday || 0);
  };

  if (activeKeys && activeKeys.length > 0) {
    for (const k of activeKeys) {
      const eff = resolveEffectiveKeyTier(k, paidUnlimited);
      const calls = getCallsForKey(data.byFingerprint[keyFingerprint(k)]);
      if (eff === "paid") {
        paidKeyCount += 1;
      } else {
        freeKeyCount += 1;
        freeCallsToday += calls;
      }
    }
  } else if (paidUnlimited) {
    paidKeyCount = Math.max(0, keyCount);
  } else {
    freeKeyCount = Math.max(0, keyCount);
  }

  const totalCallsToday = activeKeys
    ? activeKeys.reduce((sum, k) => sum + getCallsForKey(data.byFingerprint[keyFingerprint(k)]), 0)
    : Object.values(data.byFingerprint).reduce((sum, r) => sum + getCallsForKey(r), 0);

  if (!activeKeys) {
    freeCallsToday = paidUnlimited ? 0 : totalCallsToday;
  }

  const freeCapacity = freeKeyCount * quotaLimit;
  const allPaid = paidUnlimited || (paidKeyCount > 0 && freeKeyCount === 0);

  return {
    totalCallsToday,
    totalCapacity: Math.max(0, activeKeys ? activeKeys.length : keyCount) * quotaLimit,
    perKeyQuota: quotaLimit,
    day: data.day,
    paidUnlimited: allPaid,
    paidKeyCount,
    freeKeyCount,
    freeCallsToday,
    freeCapacity,
  };
}

export function resetTodayKeyUsage(): void {
  saveStore({
    day: getLocalDayString(),
    byFingerprint: {},
  });
}
