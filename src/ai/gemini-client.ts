import type {
  AiProviderMode,
  FetchedGeminiModelInfo,
  GeminiKeyTier,
  GeminiModelId,
  GeminiThinkingLevel,
  KeyRotationStrategy,
} from "../types/config";
import { diagLog } from "../platform/diag-log";
import {
  estimateTextTokensFallback,
  recordTokenUsageEvent,
} from "./token-usage-ledger";
import {
  classifyGemini429Error,
  getKeyUsageView,
  isKeyOverDailyLimit,
  isPaidOnlyGeminiModel,
  keyFingerprint,
  recordKeyCallFailure,
  recordKeyCallSuccess,
  recordKeyHealthPingSuccess,
  resolveEffectiveKeyTier,
  resolveModelFreeDailyQuota,
  resolveModelFreeRateBadge,
  resolveModelOptimalBatchSize,
} from "./key-usage-store";

export const DEFAULT_GEMINI_MODEL_ID = "gemini-4-hydrogen";
export const DEFAULT_GEMINI_THINKING_LEVEL: GeminiThinkingLevel = "high";

export const SUPPORTED_GEMINI_MODELS: FetchedGeminiModelInfo[] = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen（默认首选 · 免费 20次/天 · 5 RPM · 深度思考 High/XHigh）",
    source: "preset",
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon（仅限付费 Key · 免费 0次 · 最强旗舰深度推理）",
    source: "preset",
  },
  {
    id: "gemini-4-argon",
    label: "Gemini 4 Argon（仅限付费 Key · 免费 0次 · 旗舰推理）",
    source: "preset",
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon（仅限付费 Key · 免费 0次 · 高速推理）",
    source: "preset",
  },
  {
    id: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash（免费 20次/天 · 5 RPM · 历史兼容）",
    source: "preset",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash Lite（免费 500次/天 · 15 RPM · 历史兼容）",
    source: "preset",
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite（免费 500次/天 · 15 RPM · 历史兼容）",
    source: "preset",
  },
  {
    id: "gemini-3.6-flash",
    label: "Gemini 3.6 Flash（免费 20次/天 · 5 RPM · 历史兼容）",
    source: "preset",
  },
  {
    id: "gemma-4-31b-it",
    label: "Gemma 4 31B（免费 14,400次/天 · 30 RPM · 历史兼容）",
    source: "preset",
  },
];

const FETCHED_MODELS_CACHE_KEY = "wb_fetched_gemini_models_v1";

export interface CachedFetchedModelsBundle {
  fetchedAt: number;
  models: FetchedGeminiModelInfo[];
}

let memoryFetchedModels: CachedFetchedModelsBundle | null = null;

export function loadCachedFetchedModels(): CachedFetchedModelsBundle | null {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(FETCHED_MODELS_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as CachedFetchedModelsBundle;
        if (parsed && Array.isArray(parsed.models) && typeof parsed.fetchedAt === "number") {
          memoryFetchedModels = parsed;
          return parsed;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return memoryFetchedModels;
}

export function saveCachedFetchedModels(models: FetchedGeminiModelInfo[]): CachedFetchedModelsBundle {
  const bundle: CachedFetchedModelsBundle = {
    fetchedAt: Date.now(),
    models,
  };
  memoryFetchedModels = bundle;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(FETCHED_MODELS_CACHE_KEY, JSON.stringify(bundle));
    }
  } catch {
    // ignore storage errors
  }
  return bundle;
}

/**
 * Merges dynamically fetched live models (if any) with built-in preset models without duplicates.
 */
export function getActiveGeminiModelList(): FetchedGeminiModelInfo[] {
  const cached = loadCachedFetchedModels();
  if (!cached || cached.models.length === 0) {
    return [...SUPPORTED_GEMINI_MODELS];
  }
  const presetMap = new Map(SUPPORTED_GEMINI_MODELS.map((m) => [m.id, m]));
  const byId = new Map<string, FetchedGeminiModelInfo>();
  for (const m of cached.models) {
    if (m && m.id) {
      const preset = presetMap.get(m.id);
      byId.set(m.id, preset ? { ...m, label: preset.label } : m);
    }
  }
  for (const preset of SUPPORTED_GEMINI_MODELS) {
    if (!byId.has(preset.id)) {
      byId.set(preset.id, preset);
    }
  }
  return [...byId.values()].sort((a, b) => {
    const diff = scoreModelSortPriority(b.id) - scoreModelSortPriority(a.id);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
}

const EXCLUDED_NON_TEXT_MODEL_RE =
  /(?:embedding|imagen|veo|aqa|tts|transcribe|audio|banana|image|omni|lyria|robotics|computer-use|customtools|decision|genie|antigravity|deep-research|-live(?:-|$)|learnlm-1\.5|gemini-1\.0|gemini-1\.5|gemini-2\.0|gemini-2-flash|bison|gecko|chat-bison|text-bison)/i;

export function sanitizeGeminiKey(rawKey: string): string {
  return String(rawKey || "")
    .trim()
    .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

export function parseGeminiKeysText(rawText: string): string[] {
  return String(rawText || "")
    .split(/[\r\n,;]+/)
    .map(sanitizeGeminiKey)
    .filter((k) => k.length >= 16);
}

export const LOCAL_KEYLESS_SENTINEL = "__LOCAL_NO_KEY__";

export function parseCustomApiKeysText(rawText: string): string[] {
  return String(rawText || "")
    .split(/[\r\n,;]+/)
    .map(sanitizeGeminiKey)
    .filter((k) => k.length >= 3);
}

/**
 * Normalizes any OpenAI-compatible base URL (e.g. Ollama, LM Studio, vLLM, OpenAI):
 * - `http://127.0.0.1:11434` -> `http://127.0.0.1:11434/v1`
 * - `https://api.openai.com` -> `https://api.openai.com/v1`
 * - `https://custom.example.com/v1/chat/completions` -> `https://custom.example.com/v1`
 */
export function normalizeOpenAiBaseUrl(rawUrl: string): string {
  let u = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  u = u.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "").replace(/\/+$/, "");
  try {
    const parsed = new URL(u);
    if (!parsed.pathname || parsed.pathname === "/") {
      return `${u}/v1`;
    }
  } catch {
    // keep as-is if non-standard
  }
  return u;
}

/**
 * Normalizes a custom Gemini reverse-proxy / relay base URL:
 * - `https://my-gemini-proxy.com/v1beta/models/...` -> `https://my-gemini-proxy.com`
 */
export function normalizeGeminiCustomBaseUrl(rawUrl: string): string {
  let u = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  u = u.replace(/\/v1(?:beta)?(?:\/models.*)?$/i, "").replace(/\/+$/, "");
  return u;
}

/**
 * Extracts and parses a JSON object from LLM text, safely stripping `<think>...</think>` blocks
 * and markdown ```json fences.
 */
export function extractJsonFromLlmText<T>(rawText: string): T {
  let cleaned = String(rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1]?.trim()) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error(`模型返回内容不是合法 JSON: ${cleaned.slice(0, 120)}`);
  }
}

export type CustomHttpProxyFn = (payload: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}) => Promise<{ status: number; ok: boolean; bodyText: string }>;

/**
 * Fetches available models from an OpenAI-compatible `/models` endpoint (local Ollama, LM Studio, vLLM, or custom API).
 */
export async function fetchCustomOpenAiModels(options: {
  baseUrl: string;
  apiKeys?: string[];
  fetchFn?: typeof fetch;
  proxyHttpFn?: CustomHttpProxyFn;
  timeoutMs?: number;
}): Promise<FetchedGeminiModelInfo[]> {
  const normBase = normalizeOpenAiBaseUrl(options.baseUrl);
  if (!normBase) {
    throw new Error("请先填写自定义 API 接口地址（Base URL），例如 http://127.0.0.1:11434/v1");
  }
  const url = `${normBase}/models`;
  const firstKey = (options.apiKeys ?? []).map(sanitizeGeminiKey).find((k) => k && k !== LOCAL_KEYLESS_SENTINEL);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (firstKey) headers.Authorization = `Bearer ${firstKey}`;

  let status = 200;
  let ok = true;
  let bodyText = "";

  if (options.proxyHttpFn && !options.fetchFn) {
    const res = await options.proxyHttpFn({
      url,
      method: "GET",
      headers,
      timeoutMs: options.timeoutMs ?? 15000,
    });
    status = res.status;
    ok = res.ok;
    bodyText = res.bodyText;
  } else {
    const doFetch = options.fetchFn ?? ((inp: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(inp, init));
    const resp = await doFetch(url, { method: "GET", headers });
    status = resp.status;
    ok = resp.ok;
    bodyText = await resp.text();
  }

  if (!ok) {
    throw new Error(`拉取自定义接口模型列表失败 (HTTP ${status}): ${bodyText.slice(0, 160)}`);
  }

  const parsed = JSON.parse(bodyText) as {
    data?: Array<{ id?: string; name?: string }>;
    models?: Array<{ id?: string; name?: string }>;
  };
  const list = parsed.data ?? parsed.models ?? [];
  const out: FetchedGeminiModelInfo[] = [];
  for (const item of list) {
    const id = String(item?.id || item?.name || "").trim();
    if (!id) continue;
    out.push({
      id,
      label: `${id}（自定义接口）`,
      displayName: id,
      source: "preset",
    });
  }
  if (out.length === 0) {
    throw new Error("自定义接口 /models 返回列表为空，请直接手动输入模型名称");
  }
  return out;
}

function scoreModelSortPriority(id: string): number {
  const low = id.toLowerCase();
  let score = 0;
  if (low === "gemini-4-hydrogen") score += 1150;
  else if (low === "gemini-4-carbon") score += 1130;
  else if (low === "gemini-4-argon") score += 1120;
  else if (low === "gemini-4-neon") score += 1110;
  else if (/^gemini-[5-9]-/.test(low)) score += 1140;
  else if (low.startsWith("gemini-4-")) score += 1100;
  else if (low === "gemini-3.8-flash") score += 980;
  else if (low === "gemini-3.5-flash-lite") score += 920;
  else if (low === "gemini-3.1-flash-lite") score += 900;
  else if (low === "gemini-3.6-flash") score += 880;
  else if (low.startsWith("gemini-3.8-")) score += 860;
  else if (low.startsWith("gemini-3.7-")) score += 850;
  else if (low.startsWith("gemini-3-flash")) score += 840;
  else if (low.startsWith("gemma-4-31b")) score += 820;
  else if (low.startsWith("gemma-4-26b")) score += 810;
  else if (low.startsWith("gemini-3.6-")) score += 830;
  else if (low.startsWith("gemini-3.5-")) score += 810;
  else if (low.startsWith("gemini-3.1-")) score += 780;
  else if (low.startsWith("gemini-3-")) score += 740;
  else if (low.startsWith("gemini-2.5-")) score += 620;
  else if (low.startsWith("gemma-4-")) score += 580;
  else if (low.startsWith("gemini-")) score += 400;
  if (low.includes("latest")) score -= 15;
  if (low.includes("exp") || low.includes("001") || low.includes("002")) score -= 20;
  return score;
}

function formatTokenBadge(tokens?: number): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

interface RawGoogleModelRecord {
  name?: string;
  baseModelId?: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
  supportedActions?: string[];
}

export function normalizeRawGoogleModels(
  rawModels: RawGoogleModelRecord[],
  source: "ai_studio" | "vertex",
): FetchedGeminiModelInfo[] {
  const presetMap = new Map(SUPPORTED_GEMINI_MODELS.map((m) => [m.id, m]));
  const out = new Map<string, FetchedGeminiModelInfo>();

  for (const raw of rawModels) {
    if (!raw || typeof raw.name !== "string") continue;
    const cleanId = raw.name
      .replace(/^publishers\/google\/models\//i, "")
      .replace(/^models\//i, "")
      .trim();
    if (!cleanId) continue;
    if (!/^(?:gemini|gemma)-/i.test(cleanId)) continue;
    if (EXCLUDED_NON_TEXT_MODEL_RE.test(cleanId)) continue;

    const methods = raw.supportedGenerationMethods ?? raw.supportedActions ?? [];
    if (
      Array.isArray(methods) &&
      methods.length > 0 &&
      !methods.some((m) => /generateContent|streamGenerateContent|createInteraction/i.test(m))
    ) {
      continue;
    }

    const preset = presetMap.get(cleanId);
    const rateBadge = resolveModelFreeRateBadge(cleanId);
    const outBadge = formatTokenBadge(raw.outputTokenLimit);
    const ctxSuffix = outBadge ? ` · 输出上限 ${outBadge}` : "";
    const disp = (raw.displayName || "").trim();
    const label = preset
      ? preset.label
      : disp && disp.toLowerCase() !== cleanId.toLowerCase()
        ? `${disp}（${rateBadge}${ctxSuffix}）`
        : `${cleanId}（${rateBadge}${ctxSuffix}）`;

    out.set(cleanId, {
      id: cleanId,
      label,
      displayName: disp || cleanId,
      description: raw.description,
      inputTokenLimit: raw.inputTokenLimit,
      outputTokenLimit: raw.outputTokenLimit,
      source,
    });
  }

  return [...out.values()].sort((a, b) => {
    const diff = scoreModelSortPriority(b.id) - scoreModelSortPriority(a.id);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
}

const VERTEX_PROBE_MODEL_CANDIDATES = [
  "gemini-3.8-flash",
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3.1-flash-lite",
  "gemini-3-flash-preview",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

/**
 * Dynamically fetches the latest available Gemini text-generation models from Google AI Studio
 * (`AIza...` and 2026 `AQ....` free/paid keys) and pure Vertex AI Express (`AQ....` paid keys).
 */
export async function fetchLatestGeminiModels(options: {
  apiKeys: string[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  models: FetchedGeminiModelInfo[];
  usedMaskedKey: string;
  source: "ai_studio" | "vertex";
}> {
  const keys = options.apiKeys.map(sanitizeGeminiKey).filter((k) => k.length >= 16);
  if (keys.length === 0) {
    throw new Error("请先在密钥池中添加至少一个有效 Gemini API Key（支持免费/付费 AIza... 或 AQ.... 密钥），再拉取最新模型列表");
  }

  const doFetch = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 20000;

  const mergedById = new Map<string, FetchedGeminiModelInfo>();
  let succeededKey = "";
  let succeededSource: "ai_studio" | "vertex" = "ai_studio";
  let lastErrorMsg = "";

  // Probe up to 1 AIza key and 1 AQ. key so mixed pools discover the full union of models without slow redundant calls
  const probeKeys: string[] = [];
  const firstAiza = keys.find((k) => !k.startsWith("AQ."));
  const firstAq = keys.find((k) => k.startsWith("AQ."));
  if (firstAiza) probeKeys.push(firstAiza);
  if (firstAq) probeKeys.push(firstAq);
  for (const k of keys) {
    if (!probeKeys.includes(k) && probeKeys.length < 4) probeKeys.push(k);
  }

  const fetchFromAiStudio = async (key: string): Promise<RawGoogleModelRecord[]> => {
    const collected: RawGoogleModelRecord[] = [];
    let pageToken = "";
    for (let page = 0; page < 4; page += 1) {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
        const resp = await doFetch(url, {
          method: "GET",
          headers: { Accept: "application/json", "x-goog-api-key": key },
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!resp.ok) {
          const rawText = await resp.text().catch(() => "");
          let detail = rawText.slice(0, 160);
          try {
            const parsed = JSON.parse(rawText) as { error?: { message?: string } };
            if (parsed.error?.message) detail = parsed.error.message;
          } catch {
            // ignore
          }
          throw new Error(`HTTP ${resp.status}: ${detail}`);
        }
        const data = (await resp.json()) as {
          models?: RawGoogleModelRecord[];
          publisherModels?: RawGoogleModelRecord[];
          nextPageToken?: string;
        };
        const list = data.models ?? data.publisherModels ?? [];
        collected.push(...list);
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return collected;
  };

  const probeVertexExpress = async (key: string): Promise<RawGoogleModelRecord[]> => {
    const encKey = encodeURIComponent(key);
    let lastProbeErr = "";
    const probed = await Promise.all(
      VERTEX_PROBE_MODEL_CANDIDATES.map(async (modelId) => {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), Math.min(timeoutMs, 12000)) : null;
        try {
          const url = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encodeURIComponent(modelId)}:countTokens?key=${encKey}`;
          const resp = await doFetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "ok" }] }],
            }),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (resp.ok) {
            return {
              name: `publishers/google/models/${modelId}`,
              displayName: modelId,
              supportedActions: ["generateContent"],
            } as RawGoogleModelRecord;
          }
          const rawText = await resp.text().catch(() => "");
          try {
            const parsed = JSON.parse(rawText) as { error?: { message?: string } };
            if (parsed.error?.message) lastProbeErr = `HTTP ${resp.status}: ${parsed.error.message}`;
          } catch {
            if (!lastProbeErr && rawText) lastProbeErr = `HTTP ${resp.status}: ${rawText.slice(0, 140)}`;
          }
          return null;
        } catch (err) {
          if (!lastProbeErr) lastProbeErr = err instanceof Error ? err.message : String(err);
          return null;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
    );
    const valid = probed.filter((x): x is RawGoogleModelRecord => x !== null);
    if (valid.length === 0 && lastProbeErr) {
      throw new Error(lastProbeErr);
    }
    return valid;
  };

  for (const key of probeKeys) {
    try {
      // Try Gemini Developer API (generativelanguage.googleapis.com) FIRST for EVERY key
      // (both classic AIza... keys and 2026 Google AI Studio AQ.... keys work here with HTTP 200).
      const glRaw = await fetchFromAiStudio(key);
      const normalized = normalizeRawGoogleModels(glRaw, "ai_studio");
      if (normalized.length > 0) {
        GeminiPoolClient.rememberKeyEndpoint(key, "ai_studio");
        for (const m of normalized) {
          if (!mergedById.has(m.id)) mergedById.set(m.id, m);
        }
        if (!succeededKey) {
          succeededKey = maskKeyShort(key);
          succeededSource = "ai_studio";
        }
        continue;
      }
    } catch (glErr) {
      const glMsg = glErr instanceof Error ? glErr.message : String(glErr);
      lastErrorMsg = glMsg;

      // Fallback for pure Vertex AI Express AQ.... keys (where GCP Model Garden GET /models rejects API keys with 401)
      if (key.startsWith("AQ.")) {
        try {
          const vertexRaw = await probeVertexExpress(key);
          const normalized = normalizeRawGoogleModels(vertexRaw, "vertex");
          if (normalized.length > 0) {
            GeminiPoolClient.rememberKeyEndpoint(key, "vertex");
            for (const m of normalized) {
              if (!mergedById.has(m.id)) mergedById.set(m.id, m);
            }
            if (!succeededKey) {
              succeededKey = maskKeyShort(key);
              succeededSource = "vertex";
            }
            continue;
          }
        } catch (vErr) {
          const vMsg = vErr instanceof Error ? vErr.message : String(vErr);
          if (!/Agent Platform API has not been used|API keys are not supported/i.test(vMsg)) {
            lastErrorMsg = vMsg;
          }
        }
      }
    }
  }

  if (mergedById.size === 0) {
    throw new Error(
      `拉取最新模型列表失败${lastErrorMsg ? `（${lastErrorMsg}）` : ""}，请检查网络连接或 API Key 是否有效`,
    );
  }

  const finalModels = [...mergedById.values()].sort((a, b) => {
    const diff = scoreModelSortPriority(b.id) - scoreModelSortPriority(a.id);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return {
    models: finalModels,
    usedMaskedKey: succeededKey,
    source: succeededSource,
  };
}

export interface GeminiCallInput {
  systemInstruction: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  /** Optional explicit thinking level override ("high" | "xhigh" | "medium" | "low") */
  thinkingLevel?: GeminiThinkingLevel;
  /** Optional legacy thinking token budget (only used when explicitly specified or on Gemini 2.5 models) */
  thinkingBudget?: number;
}

export interface GeminiCallOptions {
  preferAlternateKey?: boolean;
  useReviewModel?: boolean;
  modelOverride?: string;
  /** Optional AbortSignal for instant manual pause/stop during retries or in-flight fetch */
  signal?: AbortSignal;
  /**
   * Optional per-call timeout in ms. When streaming SSE is active, this acts as the
   * idle/stall timeout between incoming chunks (reset on every chunk), while a generous
   * wall-clock ceiling still allows healthy long-thinking streams to finish.
   */
  timeoutMs?: number;
  /**
   * Prefer `:streamGenerateContent?alt=sse` (with `includeThoughts: true` when thinking is enabled)
   * so long reasoning batches emit keepalive chunks instead of sitting silent for 120–180s.
   * Defaults to `true` on real live Gemini calls (`!fetchFn` and not `"ping"`).
   */
  preferStream?: boolean;
  /**
   * When set, aborts the retry loop with `GeminiBatchTimeoutError` after this many consecutive
   * timeouts (or slow `>=105s` gateway 503 stalls) so callers can split an oversized batch
   * instead of burning through the entire key pool with the same payload.
   */
  maxConsecutiveTimeouts?: number;
}

export interface GeminiClientOptions {
  apiKeys: string[];
  model: GeminiModelId;
  reviewModel?: GeminiModelId;
  /** Reasoning depth level for Gemini 3.x / 4.x models (default: "high" for peak semantic accuracy) */
  thinkingLevel?: GeminiThinkingLevel;
  /** Provider mode: official Google Gemini, OpenAI-compatible (local Ollama/vLLM or custom endpoint), or custom Gemini proxy URL */
  providerMode?: AiProviderMode;
  /** Base URL when providerMode is "openai_compatible" or "gemini_custom_url" */
  customBaseUrl?: string;
  /** Optional explicit batch size override for local/custom APIs (0 or undefined = auto) */
  customBatchSize?: number;
  /** Optional explicit concurrency override for local/custom APIs (0 or undefined = auto) */
  customConcurrency?: number;
  /** Optional Node backend HTTP proxy function to avoid browser CORS on local/third-party endpoints */
  proxyHttpFn?: CustomHttpProxyFn;
  paidUnlimited?: boolean;
  /** Optional explicit per-key tier map keyed by raw API key or keyFingerprint */
  keyTiers?: Record<string, GeminiKeyTier>;
  rotation: KeyRotationStrategy;
  fetchFn?: typeof fetch;
  retryDelayMs?: number;
  timeoutMs?: number;
  /**
   * When true, persistently retries transient 503/504/RPM-429/network errors across all usable keys
   * until a call succeeds or `signal` is aborted by the user.
   * Defaults to `true` on real live API calls and `false` (bounded 3 rounds) on mock `fetchFn` tests.
   */
  persistentRetryOnTransient?: boolean;
  /** Optional explicit round cap when not running persistent retry */
  maxRetryRounds?: number;
}

export interface KeyConnectivityReport {
  index: number;
  maskedKey: string;
  effectiveTier: "paid" | "free";
  ok: boolean;
  status?: number;
  latencyMs: number;
  detail: string;
  callsToday: number;
  limit: number;
}

function maskKeyShort(k: string): string {
  const s = k.trim();
  if (s === LOCAL_KEYLESS_SENTINEL) return "本地免密";
  if (s.length <= 10) return "***";
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function defaultTimeoutForModel(modelId: string): number {
  const m = (modelId || "").toLowerCase();
  if (
    m.includes("pro") ||
    m.includes("argon") ||
    m.includes("carbon") ||
    m.includes("hydrogen") ||
    m.includes("neon") ||
    m.includes("3.8-flash") ||
    m.includes("3.7-flash") ||
    m.includes("3.6-flash") ||
    m.includes("3-flash")
  ) {
    return 180000;
  }
  return 120000;
}

/**
 * Returns the model's full official shared (thinking + JSON output) maxOutputTokens capacity:
 * - `gemini-4-argon` / `gemini-4-carbon`: 32,768 (official synchronous limit)
 * - `gemma-4-*`: 8,192 (respects 16K TPM total per-minute cap)
 * - `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-3*` / `gemini-2.5*`: 65,536
 */
export function resolveNativeMaxOutputTokens(modelId: string): number {
  const m = (modelId || "").trim().toLowerCase();
  if (/^gemini-4-(?:argon|carbon)/i.test(m)) return 32768;
  if (/^gemma-4-/i.test(m)) return 8192;
  if (/^gemini-(?:4|3|2\.5)/i.test(m)) return 65536;
  return 16384;
}

/**
 * Resolves the official REST `thinkingConfig` payload per model family:
 * - Gemini 3.x & 4.x: `{ thinkingLevel: "HIGH" | "XHIGH" | "MEDIUM" | "LOW" }` (`XHIGH` supported on `gemini-4-hydrogen` & `gemini-4-neon`, auto-clamped to `HIGH` elsewhere)
 * - Gemini 2.5: `{ thinkingBudget: -1 | 8192 | 2048 }` (`thinkingLevel` is unsupported on 2.5 per REST spec)
 * - Gemma 4: `undefined`
 */
export function resolveThinkingConfigForModel(
  modelId: string,
  level: GeminiThinkingLevel = DEFAULT_GEMINI_THINKING_LEVEL,
  explicitBudget?: number,
): Record<string, unknown> | undefined {
  const m = (modelId || "").trim().toLowerCase();
  if (/^gemma-/i.test(m)) return undefined;
  if (explicitBudget !== undefined) {
    return { thinkingBudget: explicitBudget };
  }
  if (/^gemini-(?:3|4)/i.test(m)) {
    const canXHigh = /^gemini-4-(?:hydrogen|neon)/i.test(m);
    const upper =
      level === "xhigh"
        ? canXHigh
          ? "XHIGH"
          : "HIGH"
        : level === "low"
          ? "LOW"
          : level === "medium"
            ? "MEDIUM"
            : "HIGH";
    return { thinkingLevel: upper };
  }
  if (/^gemini-2\.5/i.test(m)) {
    const budget = level === "low" ? 2048 : level === "medium" ? 8192 : -1;
    return { thinkingBudget: budget };
  }
  return undefined;
}

interface RawGeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

function recordGeminiResponseTokens(
  providerMode: AiProviderMode,
  targetModel: string,
  usageMeta: RawGeminiUsageMetadata | undefined,
  input: GeminiCallInput,
  rawOutputText: string,
  thoughtText = "",
): void {
  const promptTok = Math.max(0, Math.trunc(Number(usageMeta?.promptTokenCount) || 0));
  const candTok = Math.max(0, Math.trunc(Number(usageMeta?.candidatesTokenCount) || 0));
  const thoughtTok = Math.max(0, Math.trunc(Number(usageMeta?.thoughtsTokenCount) || 0));
  const cachedTok = Math.max(0, Math.trunc(Number(usageMeta?.cachedContentTokenCount) || 0));
  const totalFromApi = Math.max(0, Math.trunc(Number(usageMeta?.totalTokenCount) || 0));

  if (promptTok > 0 || candTok > 0 || totalFromApi > 0) {
    const billableOut =
      totalFromApi > promptTok
        ? Math.max(candTok + thoughtTok, totalFromApi - promptTok)
        : candTok + thoughtTok;
    recordTokenUsageEvent({
      providerMode,
      model: targetModel,
      calls: 1,
      inputTokens: promptTok,
      outputTokens: billableOut,
      thoughtTokens: thoughtTok,
      cachedInputTokens: cachedTok,
      totalTokens: Math.max(totalFromApi, promptTok + billableOut),
      estimatedCalls: 0,
    });
    return;
  }

  const estIn = estimateTextTokensFallback(`${input.systemInstruction}\n${input.userPrompt}`);
  const estThought = thoughtText ? estimateTextTokensFallback(thoughtText) : 0;
  const estOut = estimateTextTokensFallback(rawOutputText) + estThought;
  recordTokenUsageEvent({
    providerMode,
    model: targetModel,
    calls: 1,
    inputTokens: estIn,
    outputTokens: estOut,
    thoughtTokens: estThought,
    cachedInputTokens: 0,
    totalTokens: estIn + estOut,
    estimatedCalls: 1,
  });
}

export class GeminiPoolExhaustedError extends Error {
  readonly status?: number;
  readonly isKeyOrQuotaError: boolean;

  constructor(message: string, status?: number, isKeyOrQuotaError = true) {
    super(message);
    this.name = "GeminiPoolExhaustedError";
    this.status = status;
    this.isKeyOrQuotaError = isKeyOrQuotaError;
  }
}

export class GeminiAbortedError extends Error {
  constructor(message = "已按人工指令停止当前 AI 请求") {
    super(message);
    this.name = "GeminiAbortedError";
  }
}

export class GeminiBatchTimeoutError extends Error {
  readonly consecutiveTimeouts: number;

  constructor(message: string, consecutiveTimeouts: number) {
    super(message);
    this.name = "GeminiBatchTimeoutError";
    this.consecutiveTimeouts = consecutiveTimeouts;
  }
}

function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new GeminiAbortedError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GeminiAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class GeminiPoolClient {
  private static keyEndpointCache = new Map<string, "ai_studio" | "vertex">();

  static rememberKeyEndpoint(apiKey: string, source: "ai_studio" | "vertex"): void {
    const clean = sanitizeGeminiKey(apiKey);
    if (clean) GeminiPoolClient.keyEndpointCache.set(clean, source);
  }

  static getRememberedKeyEndpoint(apiKey: string): "ai_studio" | "vertex" | undefined {
    return GeminiPoolClient.keyEndpointCache.get(sanitizeGeminiKey(apiKey));
  }

  private keys: string[];
  private deadKeys = new Set<string>();
  private rateLimitedUntil = new Map<string, number>();
  private model: GeminiModelId;
  private reviewModel?: GeminiModelId;
  private thinkingLevel: GeminiThinkingLevel;
  private providerMode: AiProviderMode;
  private customBaseUrl: string;
  private customBatchSize: number;
  private customConcurrency: number;
  private proxyHttpFn?: CustomHttpProxyFn;
  private paidUnlimited: boolean;
  private keyTiers: Record<string, GeminiKeyTier>;
  private rotation: KeyRotationStrategy;
  private cursor = 0;
  private lastUsedKey: string | null = null;
  private fetchFn: typeof fetch;
  private isCustomFetch: boolean;
  private retryDelayMs?: number;
  private explicitTimeoutMs?: number;
  private persistentRetryOnTransient: boolean;
  private maxRetryRounds?: number;

  constructor(opts: GeminiClientOptions) {
    this.providerMode = opts.providerMode || "gemini_official";
    this.customBaseUrl = (opts.customBaseUrl || "").trim();
    this.customBatchSize = Math.max(0, Math.trunc(opts.customBatchSize || 0));
    this.customConcurrency = Math.max(0, Math.trunc(opts.customConcurrency || 0));
    this.proxyHttpFn = opts.proxyHttpFn;
    const cleanedKeys = opts.apiKeys.map(sanitizeGeminiKey).filter(Boolean);
    if (cleanedKeys.length === 0 && this.providerMode === "openai_compatible") {
      // Allow keyless local deployments (Ollama / LM Studio / vLLM / llama.cpp)
      this.keys = [LOCAL_KEYLESS_SENTINEL];
    } else {
      this.keys = cleanedKeys;
    }
    this.model = (opts.model || DEFAULT_GEMINI_MODEL_ID).trim() || DEFAULT_GEMINI_MODEL_ID;
    this.reviewModel = opts.reviewModel?.trim() || undefined;
    this.thinkingLevel = opts.thinkingLevel || DEFAULT_GEMINI_THINKING_LEVEL;
    this.paidUnlimited =
      this.providerMode !== "gemini_official" ? true : Boolean(opts.paidUnlimited);
    this.keyTiers = opts.keyTiers ? { ...opts.keyTiers } : {};
    this.rotation = opts.rotation;
    this.isCustomFetch = Boolean(opts.fetchFn);
    this.retryDelayMs = opts.retryDelayMs;
    this.explicitTimeoutMs = opts.timeoutMs;
    this.maxRetryRounds = opts.maxRetryRounds;
    // Live runs persistently retry 503/504/RPM-429 across all usable keys until success or manual stop!
    this.persistentRetryOnTransient =
      opts.persistentRetryOnTransient ?? (!this.isCustomFetch && opts.maxRetryRounds === undefined);
    this.fetchFn = opts.fetchFn
      ? (input, init) => opts.fetchFn!(input, init)
      : (input, init) => globalThis.fetch(input, init);
  }

  get activeProviderMode(): AiProviderMode {
    return this.providerMode;
  }

  get isCustomProvider(): boolean {
    return this.providerMode !== "gemini_official";
  }

  get hasKeys(): boolean {
    return this.keys.length > 0;
  }

  get hasCustomFetch(): boolean {
    return this.isCustomFetch;
  }

  get keyCount(): number {
    return this.keys.length;
  }

  get isPaidUnlimited(): boolean {
    return this.paidUnlimited;
  }

  get hasAnyPaidKey(): boolean {
    return this.keys.some((k) => this.resolveKeyTier(k) === "paid");
  }

  get primaryModel(): GeminiModelId {
    return this.model;
  }

  get activeReviewModel(): GeminiModelId {
    if (
      this.reviewModel &&
      /^gemini-[4-9](?:$|-)/i.test(this.model) &&
      !/^gemini-[4-9](?:$|-)/i.test(this.reviewModel)
    ) {
      return this.model;
    }
    return this.reviewModel || this.model;
  }

  get activeThinkingLevel(): GeminiThinkingLevel {
    return this.thinkingLevel;
  }

  /** User-configured explicit batch size (0 means automatic). */
  get configuredBatchSize(): number {
    return this.customBatchSize;
  }

  get optimalBatchSize(): number {
    if (this.customBatchSize >= 5) return this.customBatchSize;
    if (this.providerMode === "openai_compatible") {
      const isSelfHostedOrTunnel =
        /localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|trycloudflare\.com|ngrok|ts\.net/i.test(
          this.customBaseUrl,
        );
      return isSelfHostedOrTunnel ? 20 : 35;
    }
    return resolveModelOptimalBatchSize(this.model, this.hasAnyPaidKey);
  }

  get freeDailyQuotaPerKey(): number {
    if (this.isCustomProvider) return 999999;
    return resolveModelFreeDailyQuota(this.model);
  }

  /**
   * Recommended total parallel request workers across this key pool:
   * Local Ollama/vLLM defaults to 2 (or user override); Paid pool -> up to 8; Free pool -> 1 worker per usable key.
   */
  get recommendedConcurrency(): number {
    if (this.customConcurrency >= 1) return Math.min(10, this.customConcurrency);
    if (this.providerMode === "openai_compatible") {
      const isSelfHostedOrTunnel =
        /localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|trycloudflare\.com|ngrok|ts\.net/i.test(
          this.customBaseUrl,
        );
      return isSelfHostedOrTunnel ? 1 : Math.min(6, Math.max(2, this.keys.length * 2));
    }
    const usableCount = Math.max(
      1,
      this.keys.filter(
        (k) =>
          !this.deadKeys.has(k) &&
          !isKeyOverDailyLimit(k, this.paidUnlimited, this.getExplicitTier(k), this.model),
      ).length,
    );
    if (this.hasAnyPaidKey) {
      return Math.max(4, Math.min(8, usableCount * 3));
    }
    return Math.max(1, Math.min(8, usableCount));
  }

  get lastUsedMaskedKey(): string {
    return this.lastUsedKey ? maskKeyShort(this.lastUsedKey) : "";
  }

  resolveKeyTier(apiKey: string): "paid" | "free" {
    const explicit =
      this.keyTiers[apiKey] ?? this.keyTiers[keyFingerprint(apiKey)] ?? undefined;
    return resolveEffectiveKeyTier(apiKey, this.paidUnlimited, explicit);
  }

  private getExplicitTier(apiKey: string): GeminiKeyTier | undefined {
    return this.keyTiers[apiKey] ?? this.keyTiers[keyFingerprint(apiKey)] ?? undefined;
  }

  private resolveTargetModel(callOpts?: GeminiCallOptions): string {
    if (callOpts?.modelOverride?.trim()) return callOpts.modelOverride.trim();
    if (callOpts?.useReviewModel && this.reviewModel) {
      // Never downgrade a Gemini 4+ primary model to a non-Gemini-4+ lower-tier model
      if (/^gemini-[4-9](?:$|-)/i.test(this.model) && !/^gemini-[4-9](?:$|-)/i.test(this.reviewModel)) {
        return this.model;
      }
      return this.reviewModel;
    }
    return this.model;
  }

  private resolveTimeoutMs(targetModel: string): number {
    if (this.explicitTimeoutMs !== undefined) return this.explicitTimeoutMs;
    if (this.providerMode === "openai_compatible") return 300000;
    return defaultTimeoutForModel(targetModel);
  }

  private buildOrderedPool(candidates: string[], preferAlternateKey?: boolean): string[] {
    if (candidates.length <= 1) return candidates;

    const now = Date.now();
    const fresh = candidates.filter((k) => (this.rateLimitedUntil.get(k) ?? 0) <= now);
    const cooling = candidates.filter((k) => (this.rateLimitedUntil.get(k) ?? 0) > now);
    const activeBase = fresh.length > 0 ? [...fresh, ...cooling] : candidates;

    const rotateGroup = (group: string[]): string[] => {
      if (group.length <= 1) return group;
      let start = 0;
      if (this.rotation !== "failover") {
        start = this.cursor++ % group.length;
        if (preferAlternateKey && group.length > 1 && group[start] === this.lastUsedKey) {
          start = this.cursor++ % group.length;
        }
      } else if (preferAlternateKey && group.length > 1) {
        const lastIdx = this.lastUsedKey ? group.indexOf(this.lastUsedKey) : -1;
        start = lastIdx >= 0 ? (lastIdx + 1) % group.length : ++this.cursor % group.length;
      }
      return Array.from({ length: group.length }, (_, idx) => group[(start + idx) % group.length]);
    };

    if (this.rotation === "free_first") {
      const freeGroup = activeBase.filter((k) => this.resolveKeyTier(k) === "free");
      const paidGroup = activeBase.filter((k) => this.resolveKeyTier(k) === "paid");
      return [...rotateGroup(freeGroup), ...rotateGroup(paidGroup)];
    }

    if (this.rotation === "paid_first") {
      const paidGroup = activeBase.filter((k) => this.resolveKeyTier(k) === "paid");
      const freeGroup = activeBase.filter((k) => this.resolveKeyTier(k) === "free");
      return [...rotateGroup(paidGroup), ...rotateGroup(freeGroup)];
    }

    return rotateGroup(activeBase);
  }

  async generateStructuredJson<T>(
    input: GeminiCallInput,
    callOpts?: GeminiCallOptions,
  ): Promise<T> {
    if (this.keys.length === 0) {
      throw new GeminiPoolExhaustedError(
        "未配置 Gemini API Key，请在顶部「设置 / API 密钥池」中添加免费或付费密钥",
        401,
        true,
      );
    }

    if (this.isCustomProvider && !this.customBaseUrl) {
      throw new GeminiPoolExhaustedError(
        "已选择「自定义 API」模式，但尚未填写接口地址（Base URL）。请在顶部 API 设置中填写地址（如 http://127.0.0.1:11434/v1 或第三方接口地址）。",
        400,
        true,
      );
    }

    const targetModel = this.resolveTargetModel(callOpts);
    if (!this.isCustomProvider && isPaidOnlyGeminiModel(targetModel) && !this.hasAnyPaidKey) {
      throw new GeminiPoolExhaustedError(
        `所选模型 ${targetModel} 的 Google 免费层额度为 0（仅限已绑卡付费 Key 使用）。请切换为免费可用的 gemini-4-hydrogen（20次/天），或在密钥池将已绑卡密钥切换为「付费 Key」。`,
        403,
        true,
      );
    }
    const callerSignal = callOpts?.signal;
    if (callerSignal?.aborted) {
      throw new GeminiAbortedError();
    }

    const persistentRetry = this.persistentRetryOnTransient;
    const maxRounds = persistentRetry ? Number.POSITIVE_INFINITY : Math.max(1, this.maxRetryRounds ?? 3);
    let lastErr: unknown = null;
    let lastStatus: number | undefined;
    let sawServerOverload503 = false;
    let sawAnyDailyQuota429 = false;
    let dailyQuotaRetryText = "";
    let rpmSuggestedWaitMs = 0;

    const maxConsecutiveTimeouts =
      callOpts?.maxConsecutiveTimeouts && callOpts.maxConsecutiveTimeouts > 0
        ? Math.trunc(callOpts.maxConsecutiveTimeouts)
        : 0;
    let consecutiveTimeouts = 0;

    for (let round = 0; round < maxRounds; round += 1) {
      if (callerSignal?.aborted) {
        throw new GeminiAbortedError();
      }
      const validNotOverLimit = this.isCustomProvider
        ? this.keys.filter((k) => !this.deadKeys.has(k))
        : this.keys.filter(
            (k) =>
              !this.deadKeys.has(k) &&
              !isKeyOverDailyLimit(k, this.paidUnlimited, this.getExplicitTier(k), targetModel),
          );
      const validAny = this.keys.filter((k) => !this.deadKeys.has(k));
      const perKeyCap = resolveModelFreeDailyQuota(targetModel);

      if (!this.isCustomProvider && validNotOverLimit.length === 0 && validAny.length > 0) {
        throw new GeminiPoolExhaustedError(
          `所有可用免费 API Key 今日在模型 ${targetModel} 下均已达 ${perKeyCap} 次上限${dailyQuotaRetryText ? `（Google 提示约 ${dailyQuotaRetryText} 后重置）` : ""}（注意：在 Google AI Studio 同一项目 Project 下创建的多个 Key 共享 ${perKeyCap} 次额度；请在新建独立项目下添加免费 Key、切换付费 Key 继续使用 Gemini 4，或启用「自定义 API」）`,
          429,
          true,
        );
      }

      const baseCandidates = validNotOverLimit.length > 0 ? validNotOverLimit : this.keys;
      if (this.deadKeys.size >= this.keys.length && round > 0) {
        break;
      }

      const orderedPool = this.buildOrderedPool(baseCandidates, callOpts?.preferAlternateKey);
      let sawTransientRateLimit = false;
      const roundQueue = [...orderedPool];
      const deferredInRound = new Set<string>();
      const totalInRound = orderedPool.length;
      let attemptIdx = 0;

      while (roundQueue.length > 0) {
        if (callerSignal?.aborted) {
          throw new GeminiAbortedError();
        }
        const key = roundQueue.shift()!;
        if (this.deadKeys.has(key) && validNotOverLimit.length > 0) continue;

        // Avoid concurrent-worker stampede onto a key another worker just put into cooldown
        const coolUntil = this.rateLimitedUntil.get(key) ?? 0;
        const nowTs = Date.now();
        if (
          coolUntil > nowTs &&
          !deferredInRound.has(key) &&
          roundQueue.some((k) => !this.deadKeys.has(k) && (this.rateLimitedUntil.get(k) ?? 0) <= nowTs)
        ) {
          deferredInRound.add(key);
          roundQueue.push(key);
          continue;
        }

        const keyIdx = attemptIdx++;
        this.lastUsedKey = key;
        const explicitTier = this.getExplicitTier(key);
        const t0 = Date.now();
        try {
          const val = await this.callSingleKey<T>(key, input, targetModel, callerSignal, callOpts);
          this.rateLimitedUntil.delete(key);
          if (!this.isCustomProvider) {
            recordKeyCallSuccess(key, Date.now() - t0, this.paidUnlimited, explicitTier, targetModel);
          }
          return val;
        } catch (err) {
          if (err instanceof GeminiAbortedError || callerSignal?.aborted) {
            throw new GeminiAbortedError();
          }
          const elapsedMs = Date.now() - t0;
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const stMatch = /HTTP\s+(\d{3})/.exec(msg);
          const code = stMatch ? Number(stMatch[1]) : undefined;
          lastStatus = code;

          if (!this.isCustomProvider) {
            recordKeyCallFailure(key, code, msg, this.paidUnlimited, explicitTier, targetModel);
          }
          if (code === 503 || code === 504) {
            sawServerOverload503 = true;
          }

          if (
            code === 401 ||
            code === 403 ||
            /API_KEY_INVALID|API key not valid|requires billing/i.test(msg)
          ) {
            consecutiveTimeouts = 0;
            this.deadKeys.add(key);
            if (!this.isCustomFetch) {
              diagLog.warn(
                "密钥池",
                `密钥 ${maskKeyShort(key)} 不可用 (HTTP ${code ?? "ERR"})，已自动跳过并切换下一密钥`,
              );
            }
          } else if (code === 429) {
            consecutiveTimeouts = 0;
            const cls429 = classifyGemini429Error(msg);
            if (cls429.isDailyExhausted) {
              sawAnyDailyQuota429 = true;
              if (cls429.retryAfterText && !dailyQuotaRetryText) {
                dailyQuotaRetryText = cls429.retryAfterText;
              }
              if (!this.isCustomFetch) {
                diagLog.warn(
                  "密钥池",
                  cls429.isZeroQuota
                    ? `密钥 ${maskKeyShort(key)} 在 ${targetModel} 免费层限额为 0（仅付费可用），已跳过该密钥`
                    : `密钥 ${maskKeyShort(key)} 今日在 ${targetModel} 免费额度已满（${perKeyCap}次/天${cls429.retryAfterText ? `，约 ${cls429.retryAfterText} 后重置` : ""}），已标记跳过并切换下一密钥`,
                );
              }
              // Do NOT treat daily exhaustion as transient RPM retry; move directly to next key
            } else {
              if (!this.isCustomFetch) {
                diagLog.warn(
                  "密钥池",
                  `密钥 ${maskKeyShort(key)} 触发 429 每分钟限流 (RPM/TPM${cls429.retryAfterText ? `，建议等待 ${cls429.retryAfterText}` : ""})，正在切换下一备用密钥重试...`,
                );
              }
              if (
                this.isCustomProvider ||
                !isKeyOverDailyLimit(key, this.paidUnlimited, explicitTier, targetModel)
              ) {
                sawTransientRateLimit = true;
                const cooldownMs =
                  cls429.retryAfterSeconds && cls429.retryAfterSeconds > 0
                    ? Math.min(65000, Math.max(12000, cls429.retryAfterSeconds * 1000))
                    : this.resolveKeyTier(key) === "free"
                      ? 15000
                      : 5000;
                if (cooldownMs > rpmSuggestedWaitMs) rpmSuggestedWaitMs = cooldownMs;
                if (!this.isCustomFetch) {
                  this.rateLimitedUntil.set(key, Date.now() + cooldownMs);
                }
              }
            }
          } else if (
            code === 503 ||
            code === 504 ||
            /超时|timeout|aborted|fetch failed|network|socket|ECONNRESET/i.test(msg)
          ) {
            const isTimeoutLike =
              code === 504 ||
              /超时|timeout/i.test(msg) ||
              (code === 503 && elapsedMs >= 105000);
            if (isTimeoutLike) {
              consecutiveTimeouts += 1;
            } else {
              consecutiveTimeouts = 0;
            }
            if (
              this.isCustomProvider ||
              !isKeyOverDailyLimit(key, this.paidUnlimited, explicitTier, targetModel)
            ) {
              sawTransientRateLimit = true;
              if (!this.isCustomFetch && (code === 503 || code === 504)) {
                this.rateLimitedUntil.set(key, Date.now() + 15000);
              }
            }
            if (maxConsecutiveTimeouts > 0 && consecutiveTimeouts >= maxConsecutiveTimeouts) {
              if (!this.isCustomFetch) {
                diagLog.warn(
                  "密钥池",
                  `[第 ${round + 1} 轮 · ${keyIdx + 1}/${totalInRound}] 密钥 ${maskKeyShort(key)} 触发 ${code === 504 ? "请求超时" : `长耗时拥堵(${code ?? "NET"} · ${Math.round(elapsedMs / 1000)}s)`}，已连续超时 ${consecutiveTimeouts} 次，交由上层自动拆半重试...`,
                );
              }
              throw new GeminiBatchTimeoutError(
                `当前批次连续 ${consecutiveTimeouts} 次请求超时/长耗时中断（${msg.slice(0, 120)}）`,
                consecutiveTimeouts,
              );
            }
            if (!this.isCustomFetch) {
              diagLog.warn(
                "密钥池",
                `[第 ${round + 1} 轮 · ${keyIdx + 1}/${totalInRound}] 密钥 ${maskKeyShort(key)} 触发 ${code === 504 ? "请求超时" : `临时拥堵(${code ?? "NET"})`}，持续切换下一备用密钥重试...`,
              );
            }
            // Brief polite pacing between consecutive 503 probes across a multi-key pool (instant abort on user Stop)
            if (code === 503 && roundQueue.length > 0) {
              const interKeyDelay =
                this.retryDelayMs !== undefined ? Math.min(this.retryDelayMs, 50) : this.isCustomFetch ? 0 : 1200;
              if (interKeyDelay > 0) {
                await sleepInterruptible(interKeyDelay, callerSignal);
              }
            }
          } else {
            consecutiveTimeouts = 0;
          }
        }
      }

      // Check if ANY non-dead, non-quota-full keys remain before deciding whether to keep retrying
      const remainingUsableAfterRound = this.isCustomProvider
        ? this.keys.filter((k) => !this.deadKeys.has(k))
        : this.keys.filter(
            (k) =>
              !this.deadKeys.has(k) &&
              !isKeyOverDailyLimit(k, this.paidUnlimited, this.getExplicitTier(k), targetModel),
          );
      if (remainingUsableAfterRound.length === 0) {
        break;
      }

      // If user explicitly configured a same-tier Gemini 4 backup model, try it after round 0 hits 503
      const isPrimaryG4 = /^gemini-[4-9](?:$|-)/i.test(targetModel);
      const isReviewG4 = Boolean(this.reviewModel && /^gemini-[4-9](?:$|-)/i.test(this.reviewModel));
      const sameTierBackup =
        this.reviewModel && this.reviewModel !== targetModel && (!isPrimaryG4 || isReviewG4)
          ? this.reviewModel
          : "";
      if (
        !this.isCustomProvider &&
        sawServerOverload503 &&
        !callOpts?.modelOverride &&
        sameTierBackup &&
        round >= 1
      ) {
        if (!this.isCustomFetch) {
          diagLog.warn(
            "模型容灾",
            `主模型 ${targetModel} 持续遇到 Google 官方 503 高峰拥堵，切换至同级备援模型 ${sameTierBackup} 执行...`,
          );
        }
        return this.generateStructuredJson<T>(input, {
          ...callOpts,
          modelOverride: sameTierBackup,
        });
      }

      if (!sawTransientRateLimit || round >= maxRounds - 1) {
        break;
      }

      const waitMs =
        this.retryDelayMs !== undefined
          ? this.retryDelayMs
          : this.isCustomFetch
            ? 5
            : sawServerOverload503
              ? Math.min(20000, 6000 + round * 4000)
              : rpmSuggestedWaitMs > 0
                ? Math.min(20000, rpmSuggestedWaitMs)
                : Math.min(15000, 4000 + round * 3000);

      if (!this.isCustomFetch) {
        diagLog.warn(
          "密钥池",
          `第 ${round + 1} 轮全部 ${orderedPool.length} 个密钥均遇 ${sawServerOverload503 ? "Google 503 拥堵" : "临时限流"}（池内仍有 ${remainingUsableAfterRound.length} 个可用密钥），${Math.max(1, Math.round(waitMs / 1000))} 秒后自动开始第 ${round + 2} 轮持续重试（点击「暂停/停止」可随时人工中止）...`,
        );
      }
      await sleepInterruptible(waitMs, callerSignal);
    }

    // If every non-dead key is now marked daily-exhausted, report a crystal-clear RPD message (even if one key happened to hit 503 before RPD)
    if (!this.isCustomProvider && sawAnyDailyQuota429) {
      const remainingUsable = this.keys.filter(
        (k) =>
          !this.deadKeys.has(k) &&
          !isKeyOverDailyLimit(k, this.paidUnlimited, this.getExplicitTier(k), targetModel),
      );
      if (remainingUsable.length === 0) {
        const perKeyCap = resolveModelFreeDailyQuota(targetModel);
        throw new GeminiPoolExhaustedError(
          `所有可用免费 API Key 今日在模型 ${targetModel} 下均已达 ${perKeyCap} 次免费上限${dailyQuotaRetryText ? `（Google 提示约 ${dailyQuotaRetryText} 后重置）` : ""}！注意：此前 503 高峰反复重试也会被 Google 计入免费 20次/天 桶（现已加装熔断保护）；如需继续，请在新建独立项目添加免费 Key、切换付费 Key 或使用「自定义 API」。`,
          429,
          true,
        );
      }
    }

    // Strictly forbid auto-downgrading Gemini 4+ models to 3.8-flash or any lower-tier model on 503 congestion!
    // Only allow 503 failover if the user explicitly configured another same-tier Gemini 4+ model (or non-G4 primary explicitly configured a reviewModel).
    const isPrimaryGemini4 = /^gemini-[4-9](?:$|-)/i.test(targetModel);
    const isReviewGemini4 = Boolean(this.reviewModel && /^gemini-[4-9](?:$|-)/i.test(this.reviewModel));
    const fallback503Model =
      this.reviewModel &&
      this.reviewModel !== targetModel &&
      (!isPrimaryGemini4 || isReviewGemini4)
        ? this.reviewModel
        : "";
    if (
      !this.isCustomProvider &&
      sawServerOverload503 &&
      !callOpts?.modelOverride &&
      fallback503Model
    ) {
      if (!this.isCustomFetch) {
        diagLog.warn(
          "模型容灾",
          `主模型 ${targetModel} 持续遇到 Google 官方 503 高峰拥堵，切换至同级备援模型 ${fallback503Model} 执行...`,
        );
      }
      return this.generateStructuredJson<T>(input, {
        ...callOpts,
        modelOverride: fallback503Model,
      });
    }

    const errMsg =
      lastErr instanceof Error ? lastErr.message : "所有 API 请求均失败";
    if (!this.isCustomProvider && (lastStatus === 503 || lastStatus === 504 || /high demand|UNAVAILABLE/i.test(errMsg))) {
      throw new GeminiPoolExhaustedError(
        `Google 官方 ${targetModel} 服务器当前全球高峰拥堵 (HTTP ${lastStatus ?? 503} UNAVAILABLE)，并非您的密钥额度耗尽！为保障处理质量已锁定不降级至 3.8 等低端模型，请稍后重试或点「继续断点」`,
        lastStatus ?? 503,
        true,
      );
    }
    throw new GeminiPoolExhaustedError(
      this.isCustomProvider
        ? `自定义 API 请求失败（${errMsg}）`
        : `API 密钥池全部不可用或该 Google 项目今日在此模型额度已满（${errMsg}）`,
      lastStatus,
      true,
    );
  }

  /**
   * Tests EVERY single API key in the pool individually (one by one) so dead/unbilled keys
   * are immediately exposed instead of being hidden behind 1 working key!
   */
  async testAllKeysIndividually(
    onProgress?: (report: KeyConnectivityReport, completed: number, total: number) => void,
  ): Promise<KeyConnectivityReport[]> {
    const reports: KeyConnectivityReport[] = [];
    const pingInput: GeminiCallInput = {
      systemInstruction: 'Return JSON {"ok": true}.',
      userPrompt: "ping",
      jsonSchema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
      thinkingLevel: "low",
    };

    const isHeavyPrimaryModel =
      !this.isCustomProvider &&
      !this.isCustomFetch &&
      /(?:pro|argon|carbon|hydrogen|neon|3\.8-flash|3\.7-flash)/i.test(this.model);
    const fastGenModel = isHeavyPrimaryModel ? "gemini-3.5-flash-lite" : this.model;

    for (let i = 0; i < this.keys.length; i += 1) {
      const key = this.keys[i];
      const explicitTier = this.getExplicitTier(key);
      const effectiveTier = this.isCustomProvider ? "paid" : this.resolveKeyTier(key);
      const t0 = Date.now();
      let report: KeyConnectivityReport;
      try {
        if (isHeavyPrimaryModel) {
          // Verify target model permission via zero-cost :countTokens (~300ms) + verify generation quota via fast lite ping (~1s)
          await this.verifyModelAccessCountTokens(key, this.model);
        }
        await this.callSingleKey<{ ok: boolean }>(key, pingInput, fastGenModel);
        const latencyMs = Math.max(1, Date.now() - t0);
        const resolvedEp = GeminiPoolClient.getRememberedKeyEndpoint(key);
        const tierBadge =
          this.providerMode === "openai_compatible"
            ? "自定义 OpenAI 兼容"
            : this.providerMode === "gemini_custom_url"
              ? "自定义 Gemini 代理"
              : resolvedEp === "vertex"
                ? "付费 Vertex"
                : effectiveTier === "paid"
                  ? "付费 AI Studio"
                  : "免费 AI Studio";
        if (!this.isCustomProvider) {
          recordKeyHealthPingSuccess(key, latencyMs);
        }
        const usage = getKeyUsageView(key, this.paidUnlimited, explicitTier, this.model);
        const paidOnlyWarn =
          !this.isCustomProvider && isPaidOnlyGeminiModel(this.model) && effectiveTier === "free"
            ? " · 注意：该模型免费额度为0，若此Key已绑卡请点左侧标为「付费 Key」"
            : "";
        report = {
          index: i,
          maskedKey: maskKeyShort(key),
          effectiveTier,
          ok: true,
          status: 200,
          latencyMs,
          detail: `可用 (${tierBadge}) · ${this.model} (${latencyMs}ms)${paidOnlyWarn}`,
          callsToday: this.isCustomProvider ? 0 : usage.callsToday,
          limit: this.isCustomProvider ? 999999 : usage.limit,
        };
      } catch (err) {
        const latencyMs = Math.max(1, Date.now() - t0);
        const msg = err instanceof Error ? err.message : String(err);
        const stMatch = /HTTP\s+(\d{3})/.exec(msg);
        const code = stMatch ? Number(stMatch[1]) : undefined;
        if (!this.isCustomProvider) {
          recordKeyCallFailure(key, code, msg, this.paidUnlimited, explicitTier, this.model);
        }
        const usage = getKeyUsageView(key, this.paidUnlimited, explicitTier, this.model);
        report = {
          index: i,
          maskedKey: maskKeyShort(key),
          effectiveTier,
          ok: false,
          status: code,
          latencyMs,
          detail: (this.isCustomProvider ? msg : usage.lastError || msg).slice(0, 140),
          callsToday: this.isCustomProvider ? 0 : usage.callsToday,
          limit: this.isCustomProvider ? 999999 : usage.limit,
        };
      }
      reports.push(report);
      onProgress?.(report, i + 1, this.keys.length);
    }

    return reports;
  }

  private async verifyModelAccessCountTokens(apiKey: string, targetModel: string): Promise<void> {
    const encModel = encodeURIComponent(targetModel);
    const encKey = encodeURIComponent(apiKey);
    const body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
    });
    const remembered = GeminiPoolClient.getRememberedKeyEndpoint(apiKey);

    const probeOnce = async (url: string, source: "ai_studio" | "vertex") => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
      try {
        const resp = await this.fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body,
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (resp.ok) {
          GeminiPoolClient.rememberKeyEndpoint(apiKey, source);
          return { ok: true as const, status: 200, detail: "" };
        }
        const rawText = await resp.text().catch(() => "");
        let detail = rawText.slice(0, 160);
        try {
          const parsed = JSON.parse(rawText) as { error?: { message?: string } };
          if (parsed.error?.message) detail = parsed.error.message;
        } catch {
          // ignore
        }
        return { ok: false as const, status: resp.status, detail };
      } catch (err) {
        return {
          ok: false as const,
          status: 503,
          detail: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const studioCtUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encModel}:countTokens`;
    const vertexCtUrl = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encModel}:countTokens?key=${encKey}`;

    if (remembered === "vertex") {
      const vr = await probeOnce(vertexCtUrl, "vertex");
      if (vr.ok) return;
    }

    const sr = await probeOnce(studioCtUrl, "ai_studio");
    if (sr.ok) return;

    if (apiKey.startsWith("AQ.") && sr.status !== 429) {
      const vr = await probeOnce(vertexCtUrl, "vertex");
      if (vr.ok) return;
    }

    throw new Error(`Gemini HTTP ${sr.status}${sr.detail ? `: ${sr.detail}` : ""}`);
  }

  private async executeCustomHttpPost(
    url: string,
    headers: Record<string, string>,
    bodyStr: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number; bodyText: string }> {
    if (this.proxyHttpFn && !this.isCustomFetch) {
      return this.proxyHttpFn({
        url,
        method: "POST",
        headers,
        body: bodyStr,
        timeoutMs,
      });
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const resp = await this.fetchFn(url, {
        method: "POST",
        headers,
        body: bodyStr,
        ...(controller ? { signal: controller.signal } : {}),
      });
      const bodyText = await resp.text().catch(() => "");
      return { ok: resp.ok, status: resp.status, bodyText };
    } catch (err) {
      if (controller?.signal.aborted) {
        return { ok: false, status: 504, bodyText: `请求超时 (${timeoutMs}ms)` };
      }
      return {
        ok: false,
        status: 503,
        bodyText: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async callOpenAiCompatible<T>(
    apiKey: string,
    input: GeminiCallInput,
    targetModel: string,
    timeoutMs: number,
  ): Promise<T> {
    const normBase = normalizeOpenAiBaseUrl(this.customBaseUrl);
    if (!normBase) {
      throw new Error("未配置自定义 OpenAI 兼容接口地址（Base URL）");
    }
    const endpoint = `${normBase}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (apiKey && apiKey !== LOCAL_KEYLESS_SENTINEL) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const isPing = input.userPrompt === "ping";
    const jsonFormatAppendix = isPing
      ? '\n\n请直接输出严格合法的 JSON 对象：{"ok": true}'
      : '\n\n## 输出 JSON 格式硬性约束\n请仅输出严格合法的 JSON 对象（绝不要包裹在 Markdown 代码块外附加多余解释），结构必须严格为：\n{"items":[{"id":"r_0","clauseBreaks":[4],"screenEnds":[9],"atSplits":[4],"compactSameScreen":false}]}';

    const messages = [
      { role: "system", content: `${input.systemInstruction}${jsonFormatAppendix}` },
      { role: "user", content: input.userPrompt },
    ];

    const sendAttempt = async (withJsonObjectFormat: boolean, useSseStream: boolean) => {
      const payload: Record<string, unknown> = {
        model: targetModel,
        temperature: 0.1,
        messages,
      };
      if (useSseStream) {
        payload.stream = true;
        payload.stream_options = { include_usage: true };
      }
      if (withJsonObjectFormat) {
        payload.response_format = { type: "json_object" };
      }
      return this.executeCustomHttpPost(endpoint, headers, JSON.stringify(payload), timeoutMs);
    };

    // Use SSE streaming on real/tunneled OpenAI endpoints so Cloudflare Tunnels (100s first-byte timeout) never drop long reasoning batches
    const preferStream = !isPing && !this.isCustomFetch;
    let res = await sendAttempt(true, preferStream);
    if (!res.ok && (res.status === 400 || res.status === 422)) {
      // Retry without response_format / stream_options for models that reject json_object or stream_options
      res = await sendAttempt(false, false);
    }

    if (!res.ok) {
      let detail = res.bodyText.slice(0, 180);
      try {
        const j = JSON.parse(res.bodyText) as { error?: { message?: string } | string };
        if (typeof j.error === "string") detail = j.error;
        else if (j.error?.message) detail = j.error.message;
      } catch {
        // ignore
      }
      throw new Error(`CustomAPI HTTP ${res.status}: ${detail}`);
    }

    interface OpenAiUsageBlock {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
      completion_tokens_details?: { reasoning_tokens?: number };
    }
    interface LlamaCppTimingsBlock {
      prompt_n?: number;
      predicted_n?: number;
    }

    let textContent = "";
    let reasoningText = "";
    let reportedUsage: OpenAiUsageBlock | undefined;
    let reportedTimings: LlamaCppTimingsBlock | undefined;

    const trimmedBody = res.bodyText.trim();
    if (trimmedBody.startsWith("{")) {
      const data = JSON.parse(trimmedBody) as {
        choices?: Array<{
          message?: {
            content?: string | Array<{ type?: string; text?: string }>;
            reasoning_content?: string;
          };
        }>;
        usage?: OpenAiUsageBlock;
        timings?: LlamaCppTimingsBlock;
      };
      const msg = data.choices?.[0]?.message;
      const rawContent = msg?.content;
      textContent = Array.isArray(rawContent)
        ? rawContent.map((p) => p.text ?? "").join("")
        : String(rawContent ?? "");
      reasoningText = String(msg?.reasoning_content ?? "");
      reportedUsage = data.usage;
      reportedTimings = data.timings;
    } else {
      // Assemble SSE stream chunks (`data: {"choices":[{"delta":{"content":"..."}}],"usage":{...}}`)
      const parts: string[] = [];
      const reasonParts: string[] = [];
      for (const rawLine of trimmedBody.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const chunkStr = line.slice(5).trim();
        if (!chunkStr || chunkStr === "[DONE]") continue;
        try {
          const chunk = JSON.parse(chunkStr) as {
            choices?: Array<{
              delta?: { content?: string; reasoning_content?: string };
              message?: { content?: string; reasoning_content?: string };
            }>;
            usage?: OpenAiUsageBlock;
            timings?: LlamaCppTimingsBlock;
          };
          const piece =
            chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? "";
          if (piece) parts.push(piece);
          const rPiece =
            chunk.choices?.[0]?.delta?.reasoning_content ??
            chunk.choices?.[0]?.message?.reasoning_content ??
            "";
          if (rPiece) reasonParts.push(rPiece);
          if (chunk.usage && (chunk.usage.prompt_tokens || chunk.usage.completion_tokens)) {
            reportedUsage = chunk.usage;
          }
          if (chunk.timings && (chunk.timings.prompt_n || chunk.timings.predicted_n)) {
            reportedTimings = chunk.timings;
          }
        } catch {
          // skip non-JSON keepalive or metadata chunks
        }
      }
      textContent = parts.join("");
      reasoningText = reasonParts.join("");
    }

    if (!textContent.trim()) {
      throw new Error("CustomAPI HTTP 500: 自定义模型返回内容为空");
    }
    const parsedVal = extractJsonFromLlmText<T>(textContent);

    const uIn = Math.max(
      0,
      Math.trunc(Number(reportedUsage?.prompt_tokens ?? reportedTimings?.prompt_n) || 0),
    );
    const uOut = Math.max(
      0,
      Math.trunc(Number(reportedUsage?.completion_tokens ?? reportedTimings?.predicted_n) || 0),
    );
    const uReason = Math.max(
      0,
      Math.trunc(Number(reportedUsage?.completion_tokens_details?.reasoning_tokens) || 0),
    );
    const uCached = Math.max(
      0,
      Math.trunc(Number(reportedUsage?.prompt_tokens_details?.cached_tokens) || 0),
    );
    const uTotal = Math.max(0, Math.trunc(Number(reportedUsage?.total_tokens) || 0));

    if (uIn > 0 || uOut > 0) {
      recordTokenUsageEvent({
        providerMode: "openai_compatible",
        model: targetModel,
        calls: 1,
        inputTokens: uIn,
        outputTokens: uOut,
        thoughtTokens: uReason || (reasoningText ? estimateTextTokensFallback(reasoningText) : 0),
        cachedInputTokens: uCached,
        totalTokens: Math.max(uTotal, uIn + uOut),
        estimatedCalls: 0,
      });
    } else {
      const thinkMatches = textContent.match(/<think>[\s\S]*?<\/think>/gi);
      const inlineThink = thinkMatches ? thinkMatches.join("\n") : "";
      const estIn = estimateTextTokensFallback(
        `${input.systemInstruction}${jsonFormatAppendix}\n${input.userPrompt}`,
      );
      const estThought =
        reasoningText || inlineThink
          ? estimateTextTokensFallback(`${reasoningText}\n${inlineThink}`)
          : 0;
      const visibleClean = textContent.replace(/<think>[\s\S]*?<\/think>/gi, "");
      const estOut = estimateTextTokensFallback(visibleClean) + estThought;
      recordTokenUsageEvent({
        providerMode: "openai_compatible",
        model: targetModel,
        calls: 1,
        inputTokens: estIn,
        outputTokens: estOut,
        thoughtTokens: estThought,
        cachedInputTokens: 0,
        totalTokens: estIn + estOut,
        estimatedCalls: 1,
      });
    }

    return parsedVal;
  }

  private async callSingleKey<T>(
    apiKey: string,
    input: GeminiCallInput,
    targetModel = this.model,
    callerSignal?: AbortSignal,
    callOpts?: GeminiCallOptions,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      throw new GeminiAbortedError();
    }
    const baseTimeoutMs = this.resolveTimeoutMs(targetModel);
    const activeTimeoutMs =
      callOpts?.timeoutMs && callOpts.timeoutMs > 0
        ? Math.trunc(callOpts.timeoutMs)
        : baseTimeoutMs;
    if (this.providerMode === "openai_compatible") {
      return this.callOpenAiCompatible<T>(apiKey, input, targetModel, activeTimeoutMs);
    }
    const isPing = input.userPrompt === "ping";
    // Prefer SSE streaming on live Gemini calls so thinking batches emit keepalive chunks
    // instead of hanging silently past 120–180s gateway/proxy idle timeouts.
    const preferStream =
      callOpts?.preferStream !== undefined
        ? Boolean(callOpts.preferStream) && !isPing
        : !this.isCustomFetch && !isPing;
    const isVertexKey = apiKey.startsWith("AQ.");
    const nativeMaxTokens = resolveNativeMaxOutputTokens(targetModel);
    const requestedLevel = input.thinkingLevel ?? this.thinkingLevel;
    const primaryThinkingConfig = resolveThinkingConfigForModel(
      targetModel,
      requestedLevel,
      input.thinkingBudget,
    );

    const buildBody = (
      maxTokens: number,
      thinkingCfg?: Record<string, unknown>,
      enableThoughtStream = false,
    ) => {
      const effectiveThinking =
        thinkingCfg && enableThoughtStream && !("includeThoughts" in thinkingCfg)
          ? { ...thinkingCfg, includeThoughts: true }
          : thinkingCfg;
      return {
        systemInstruction: {
          parts: [{ text: input.systemInstruction }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: input.userPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: maxTokens,
          responseMimeType: "application/json",
          responseSchema: input.jsonSchema,
          ...(effectiveThinking ? { thinkingConfig: effectiveThinking } : {}),
        },
      };
    };

    const toStreamEndpoint = (url: string): string => {
      const replaced = url.replace(/:generateContent(?=\?|$)/, ":streamGenerateContent");
      return replaced.includes("?") ? `${replaced}&alt=sse` : `${replaced}?alt=sse`;
    };

    const callEndpointOnce = async (
      endpoint: string,
      headers: Record<string, string>,
      maxTokens: number,
      thinkingCfg: Record<string, unknown> | undefined = primaryThinkingConfig,
      useStream = false,
    ): Promise<
      | { ok: true; value: T }
      | { ok: false; status: number; detail: string; fromStream?: boolean }
    > => {
      const controller =
        typeof AbortController !== "undefined" ? new AbortController() : null;
      const onCallerAbort = () => controller?.abort(new GeminiAbortedError());
      if (callerSignal?.aborted) {
        throw new GeminiAbortedError();
      }
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

      const idleTimeoutMs = activeTimeoutMs;
      const totalCeilingMs = useStream ? Math.max(activeTimeoutMs * 2, 360000) : activeTimeoutMs;
      let timedOutReason = "";
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let totalTimer: ReturnType<typeof setTimeout> | null = null;

      const clearAllTimers = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
      };

      const resetIdleTimer = () => {
        if (!controller) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOutReason = useStream
            ? `流式响应空闲超时 (${idleTimeoutMs}ms 无新数据)`
            : `请求超时 (${idleTimeoutMs}ms)`;
          controller.abort(new Error(`Gemini ${timedOutReason}`));
        }, idleTimeoutMs);
      };

      if (controller) {
        resetIdleTimer();
        if (useStream) {
          totalTimer = setTimeout(() => {
            timedOutReason = `流式请求总耗时超限 (${totalCeilingMs}ms)`;
            controller.abort(new Error(`Gemini ${timedOutReason}`));
          }, totalCeilingMs);
        }
      }

      const targetUrl = useStream ? toStreamEndpoint(endpoint) : endpoint;
      const reqHeaders = useStream ? { ...headers, Accept: "text/event-stream" } : headers;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      try {
        const resp = await this.fetchFn(targetUrl, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(buildBody(maxTokens, thinkingCfg, useStream)),
          ...(controller ? { signal: controller.signal } : {}),
        });

        if (!resp.ok) {
          const rawErr = await resp.text().catch(() => "");
          let detail = "";
          try {
            const j = JSON.parse(rawErr) as { error?: { message?: string; status?: string } };
            detail = j.error?.message || j.error?.status || rawErr.slice(0, 180);
          } catch {
            detail = rawErr.slice(0, 180);
          }
          return { ok: false, status: resp.status, detail, fromStream: useStream };
        }

        let thoughtText = "";
        let nonThoughtText = "";
        let allTextFallback = "";
        let usageMetadata: RawGeminiUsageMetadata | undefined;

        const contentType = (resp.headers?.get?.("content-type") || "").toLowerCase();
        const canReadSse = useStream && Boolean(resp.body && typeof resp.body.getReader === "function") && !contentType.includes("application/json");

        if (canReadSse && resp.body) {
          resetIdleTimer();
          reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          const thoughtParts: string[] = [];
          const nonThoughtParts: string[] = [];
          const allParts: string[] = [];
          let inBandErr: { status: number; detail: string } | null = null;

          const consumeSseLine = (rawLine: string) => {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) return;
            const payloadStr = line.slice(5).trim();
            if (!payloadStr || payloadStr === "[DONE]") return;
            try {
              const chunk = JSON.parse(payloadStr) as {
                error?: { code?: number; message?: string; status?: string };
                candidates?: Array<{
                  content?: { parts?: Array<{ text?: string; thought?: boolean }> };
                }>;
                usageMetadata?: RawGeminiUsageMetadata;
              };
              if (chunk.error) {
                const errCode = Number(chunk.error.code) || 503;
                inBandErr = {
                  status: errCode,
                  detail: chunk.error.message || chunk.error.status || "流式响应中断",
                };
                return;
              }
              const parts = chunk.candidates?.[0]?.content?.parts ?? [];
              for (const p of parts) {
                const txt = p.text ?? "";
                if (!txt) continue;
                allParts.push(txt);
                if (p.thought) thoughtParts.push(txt);
                else nonThoughtParts.push(txt);
              }
              if (chunk.usageMetadata) {
                usageMetadata = { ...(usageMetadata ?? {}), ...chunk.usageMetadata };
              }
            } catch {
              // skip non-JSON keepalive comments/metadata
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              resetIdleTimer();
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split(/\r?\n/);
              buf = lines.pop() ?? "";
              for (const ln of lines) {
                consumeSseLine(ln);
                if (inBandErr) break;
              }
              if (inBandErr) break;
            }
          }
          if (!inBandErr) {
            const tail = buf + decoder.decode();
            if (tail.trim()) {
              for (const ln of tail.split(/\r?\n/)) {
                consumeSseLine(ln);
                if (inBandErr) break;
              }
            }
          }
          if (inBandErr) {
            const errObj = inBandErr as { status: number; detail: string };
            return { ok: false, status: errObj.status, detail: errObj.detail, fromStream: true };
          }
          thoughtText = thoughtParts.join("");
          nonThoughtText = nonThoughtParts.join("");
          allTextFallback = allParts.join("");
        } else {
          const data = (await resp.json()) as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string; thought?: boolean }> };
            }>;
            usageMetadata?: RawGeminiUsageMetadata;
          };
          const parts = data.candidates?.[0]?.content?.parts ?? [];
          thoughtText = parts
            .filter((p) => p.thought)
            .map((p) => p.text ?? "")
            .join("");
          nonThoughtText = parts
            .filter((p) => !p.thought)
            .map((p) => p.text ?? "")
            .join("");
          allTextFallback = parts.map((p) => p.text ?? "").join("");
          usageMetadata = data.usageMetadata;
        }

        const rawText = nonThoughtText.trim() ? nonThoughtText : allTextFallback;
        if (!rawText.trim()) {
          return {
            ok: false,
            status: useStream ? 503 : 500,
            detail: "Gemini 返回空内容",
            fromStream: useStream,
          };
        }
        let parsedValue: T;
        try {
          parsedValue = JSON.parse(rawText) as T;
        } catch (parseErr) {
          if (useStream) {
            return {
              ok: false,
              status: 503,
              detail: `流式 JSON 片段不完整 (${parseErr instanceof Error ? parseErr.message.slice(0, 80) : "parse error"})`,
              fromStream: true,
            };
          }
          throw parseErr;
        }
        recordGeminiResponseTokens(
          this.providerMode,
          targetModel,
          usageMetadata,
          input,
          rawText,
          thoughtText,
        );
        return { ok: true, value: parsedValue };
      } catch (fetchErr) {
        if (callerSignal?.aborted) {
          throw new GeminiAbortedError();
        }
        if (controller?.signal.aborted) {
          return {
            ok: false,
            status: 504,
            detail: timedOutReason || `请求超时 (${activeTimeoutMs}ms)`,
            fromStream: useStream,
          };
        }
        if (fetchErr instanceof SyntaxError) {
          throw fetchErr;
        }
        const errMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        return {
          ok: false,
          status: 503,
          detail: `网络传输中断 (${errMsg.slice(0, 80)})`,
          fromStream: useStream,
        };
      } finally {
        clearAllTimers();
        callerSignal?.removeEventListener("abort", onCallerAbort);
        if (reader) {
          reader.cancel().catch(() => {});
        }
      }
    };

    const callEndpoint = async (endpoint: string, headers: Record<string, string>) => {
      if (preferStream) {
        const streamed = await callEndpointOnce(
          endpoint,
          headers,
          nativeMaxTokens,
          primaryThinkingConfig,
          true,
        );
        if (streamed.ok) return streamed;
        // Do not double-spend quota on 401/429/503 overload, 504 timeout, or clearly invalid/unbilled keys
        if (
          streamed.status === 401 ||
          streamed.status === 429 ||
          streamed.status === 503 ||
          streamed.status === 504 ||
          (streamed.status === 403 &&
            /API_KEY_INVALID|API key not valid|requires billing/i.test(streamed.detail || ""))
        ) {
          return streamed;
        }
        // If streamGenerateContent or includeThoughts is blocked/unsupported (400/403/404/405/501),
        // seamlessly fall through to standard unary :generateContent below.
      }
      const first = await callEndpointOnce(
        endpoint,
        headers,
        nativeMaxTokens,
        primaryThinkingConfig,
        false,
      );
      if (first.ok) return first;
      if (first.status === 400 && primaryThinkingConfig && /thinking/i.test(first.detail || "")) {
        if (primaryThinkingConfig.thinkingLevel === "XHIGH") {
          const retryHigh = await callEndpointOnce(
            endpoint,
            headers,
            nativeMaxTokens,
            { thinkingLevel: "HIGH" },
            false,
          );
          if (retryHigh.ok) return retryHigh;
        }
        const retryNoThink = await callEndpointOnce(
          endpoint,
          headers,
          nativeMaxTokens,
          undefined,
          false,
        );
        if (retryNoThink.ok) return retryNoThink;
      }
      if (
        first.status === 400 &&
        /max_output_tokens|maxOutputTokens|invalid argument|token/i.test(first.detail || "token")
      ) {
        const fallback16k = await callEndpointOnce(endpoint, headers, 16384, undefined, false);
        if (fallback16k.ok) return fallback16k;
        const fallback8k = await callEndpointOnce(endpoint, headers, 8192, undefined, false);
        if (fallback8k.ok) return fallback8k;
      }
      return first;
    };

    const encModel = encodeURIComponent(targetModel);
    const encKey = encodeURIComponent(apiKey);
    if (this.providerMode === "gemini_custom_url") {
      const customBase = normalizeGeminiCustomBaseUrl(this.customBaseUrl);
      if (!customBase) {
        throw new Error("未配置自定义 Gemini 代理地址（Base URL）");
      }
      const customGeminiUrl = `${customBase}/v1beta/models/${encModel}:generateContent`;
      const customHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        Authorization: `Bearer ${apiKey}`,
      };
      if (this.proxyHttpFn && !this.isCustomFetch) {
        const tryViaProxy = async (maxTok: number, thinkCfg?: Record<string, unknown>) => {
          const r = await this.executeCustomHttpPost(
            customGeminiUrl,
            customHeaders,
            JSON.stringify(buildBody(maxTok, thinkCfg)),
            activeTimeoutMs,
          );
          if (!r.ok) {
            return { ok: false as const, status: r.status, detail: r.bodyText.slice(0, 180) };
          }
          const d = JSON.parse(r.bodyText) as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string; thought?: boolean }> };
            }>;
            usageMetadata?: RawGeminiUsageMetadata;
          };
          const pts = d.candidates?.[0]?.content?.parts ?? [];
          const thTxt = pts.filter((p) => p.thought).map((p) => p.text ?? "").join("");
          const nonTh = pts.filter((p) => !p.thought).map((p) => p.text ?? "").join("");
          const txt = nonTh.trim() ? nonTh : pts.map((p) => p.text ?? "").join("");
          const val = extractJsonFromLlmText<T>(txt);
          recordGeminiResponseTokens(
            "gemini_custom_url",
            targetModel,
            d.usageMetadata,
            input,
            txt,
            thTxt,
          );
          return { ok: true as const, value: val };
        };
        let cRes = await tryViaProxy(nativeMaxTokens, primaryThinkingConfig);
        if (!cRes.ok && cRes.status === 400 && primaryThinkingConfig) {
          cRes = await tryViaProxy(nativeMaxTokens, undefined);
        }
        if (cRes.ok) return cRes.value;
        throw new Error(`GeminiProxy HTTP ${cRes.status}: ${cRes.detail}`);
      }
      const cRes = await callEndpoint(customGeminiUrl, customHeaders);
      if (cRes.ok) return cRes.value;
      throw new Error(`GeminiProxy HTTP ${cRes.status}${cRes.detail ? `: ${cRes.detail}` : ""}`);
    }
    const aiStudioUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encModel}:generateContent`;
    const vertexV1Url = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encModel}:generateContent?key=${encKey}`;
    const vertexBetaUrl = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encModel}:generateContent?key=${encKey}`;

    const callVertex = async () => {
      if (primaryThinkingConfig) {
        const vBetaFirst = await callEndpoint(vertexBetaUrl, {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        });
        if (vBetaFirst.ok) return vBetaFirst;
        if (vBetaFirst.status === 429 || vBetaFirst.status === 503 || vBetaFirst.status === 504) {
          return vBetaFirst;
        }
      }
      const v1Res = await callEndpoint(vertexV1Url, {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      });
      if (v1Res.ok) return v1Res;
      if (v1Res.status === 404 || v1Res.status === 400) {
        return callEndpoint(vertexBetaUrl, {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        });
      }
      return v1Res;
    };

    const remembered = this.isCustomFetch
      ? undefined
      : GeminiPoolClient.getRememberedKeyEndpoint(apiKey);

    if (remembered === "vertex") {
      const vRes = await callVertex();
      if (vRes.ok) return vRes.value;
      if (vRes.status === 401 || vRes.status === 403 || vRes.status === 404) {
        const sRes = await callEndpoint(aiStudioUrl, {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        });
        if (sRes.ok) {
          GeminiPoolClient.rememberKeyEndpoint(apiKey, "ai_studio");
          return sRes.value;
        }
      }
      throw new Error(`Gemini HTTP ${vRes.status}${vRes.detail ? `: ${vRes.detail}` : ""}`);
    }

    // Default: try Gemini Developer API (generativelanguage.googleapis.com) FIRST for BOTH AIza... and 2026 AQ.... keys!
    const studioRes = await callEndpoint(aiStudioUrl, {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    });
    if (studioRes.ok) {
      if (!this.isCustomFetch) GeminiPoolClient.rememberKeyEndpoint(apiKey, "ai_studio");
      return studioRes.value;
    }

    // Rate-limit / transient errors on AI Studio mean the key belongs to AI Studio; do not waste a call on Vertex
    if (studioRes.status === 429 || studioRes.status === 503 || studioRes.status === 504) {
      if (!this.isCustomFetch) GeminiPoolClient.rememberKeyEndpoint(apiKey, "ai_studio");
      throw new Error(`Gemini HTTP ${studioRes.status}${studioRes.detail ? `: ${studioRes.detail}` : ""}`);
    }

    // If an AQ.... key is a pure Vertex AI Express key (rejected by generativelanguage), seamlessly fall back to Vertex AI
    if (isVertexKey || studioRes.status === 404) {
      const vRes = await callVertex();
      if (vRes.ok) {
        if (!this.isCustomFetch) GeminiPoolClient.rememberKeyEndpoint(apiKey, "vertex");
        return vRes.value;
      }
      if (
        isVertexKey &&
        !/Agent Platform API has not been used|API keys are not supported/i.test(vRes.detail || "") &&
        /API_KEY_INVALID|API key not valid/i.test(studioRes.detail || "")
      ) {
        const hint = /requires billing/i.test(vRes.detail)
          ? "（该 AQ. 密钥属于 Vertex AI，需开启 Google Cloud 结算）"
          : "";
        throw new Error(`Gemini HTTP ${vRes.status}: ${vRes.detail}${hint}`);
      }
    }

    throw new Error(`Gemini HTTP ${studioRes.status}${studioRes.detail ? `: ${studioRes.detail}` : ""}`);
  }
}
