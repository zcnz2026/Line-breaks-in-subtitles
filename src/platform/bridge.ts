import {
  fetchLatestGeminiModels,
  normalizeRawGoogleModels,
  parseCustomApiKeysText,
  parseGeminiKeysText,
} from "../ai/gemini-client";
import type {
  ModelPricingRule,
  TokenUsageDelta,
  TokenUsageLedgerData,
} from "../ai/token-usage-ledger";
import type { FetchedGeminiModelInfo, OAuthSessionInfo } from "../types/config";

const FALLBACK_CUSTOM_KEYS_STORAGE = "wb_fallback_custom_api_keys_v1";

function maskFallbackKey(k: string): string {
  const s = k.trim();
  if (s.length <= 10) return "***";
  return `${s.slice(0, 5)}...${s.slice(-4)}`;
}

function readFallbackCustomKeys(): string[] {
  try {
    const raw = localStorage.getItem(FALLBACK_CUSTOM_KEYS_STORAGE);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.map((x) => String(x || "").trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function clearFallbackCustomKeys(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(FALLBACK_CUSTOM_KEYS_STORAGE);
    }
  } catch {
    // ignore
  }
}

function writeFallbackCustomKeys(keys: string[]): { count: number; maskedKeys: string[] } {
  try {
    if (typeof localStorage !== "undefined") {
      if (keys.length === 0) {
        localStorage.removeItem(FALLBACK_CUSTOM_KEYS_STORAGE);
      } else {
        localStorage.setItem(FALLBACK_CUSTOM_KEYS_STORAGE, JSON.stringify(keys));
      }
    }
  } catch {
    // ignore
  }
  return { count: keys.length, maskedKeys: keys.map(maskFallbackKey) };
}

function getLocalSessionToken(): string {
  if (typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  const fromQuery = url.searchParams.get("wb_token");
  if (fromQuery) {
    sessionStorage.setItem("wb_session_token", fromQuery);
    url.searchParams.delete("wb_token");
    window.history.replaceState({}, "", url.toString());
    return fromQuery;
  }
  return sessionStorage.getItem("wb_session_token") ?? "";
}

async function callHost<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
  const token = getLocalSessionToken();
  const resp = await fetch(`/api/${command}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Workbench-Token": token,
    },
    body: JSON.stringify(payload),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: T;
    error?: string;
  };
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `本地服务桥接调用失败 (${resp.status})`);
  }
  return data.result as T;
}

export const hostBridge = {
  initSessionToken(): void {
    getLocalSessionToken();
  },

  getAuthStatus(): Promise<OAuthSessionInfo> {
    return callHost<OAuthSessionInfo>("get_auth_status");
  },

  saveOAuthClientJson(rawJson: string): Promise<OAuthSessionInfo> {
    return callHost<OAuthSessionInfo>("save_oauth_client_json", { rawJson });
  },

  startOAuthLogin(): Promise<OAuthSessionInfo> {
    return callHost<OAuthSessionInfo>("start_oauth_login");
  },

  logoutOAuth(): Promise<OAuthSessionInfo> {
    return callHost<OAuthSessionInfo>("logout_oauth");
  },

  getValidAccessToken(): Promise<string> {
    return callHost<string>("get_valid_access_token");
  },

  getGeminiKeySummary(): Promise<{ count: number; maskedKeys: string[] }> {
    return callHost<{ count: number; maskedKeys: string[] }>("get_gemini_key_summary");
  },

  saveGeminiKeys(rawKeysText: string): Promise<{ count: number; maskedKeys: string[] }> {
    return callHost<{ count: number; maskedKeys: string[] }>("save_gemini_keys", {
      rawKeysText,
    });
  },

  getPlainGeminiKeys(): Promise<string[]> {
    return callHost<string[]>("get_plain_gemini_keys");
  },

  async getCustomApiKeySummary(): Promise<{ count: number; maskedKeys: string[] }> {
    try {
      const res = await callHost<{ count: number; maskedKeys: string[] }>("get_custom_api_key_summary");
      // Host encrypted vault is reachable: purge any legacy plaintext localStorage fallback
      if (res.count > 0) clearFallbackCustomKeys();
      return res;
    } catch {
      const fb = readFallbackCustomKeys();
      return { count: fb.length, maskedKeys: fb.map(maskFallbackKey) };
    }
  },

  async saveCustomApiKeys(rawKeysText: string): Promise<{ count: number; maskedKeys: string[] }> {
    const parsed = parseCustomApiKeysText(rawKeysText);
    try {
      const res = await callHost<{ count: number; maskedKeys: string[] }>("save_custom_api_keys", {
        rawKeysText,
      });
      // Never mirror plaintext custom API keys in localStorage once encrypted host vault succeeded
      clearFallbackCustomKeys();
      return res;
    } catch {
      return writeFallbackCustomKeys(parsed);
    }
  },

  async getPlainCustomApiKeys(): Promise<string[]> {
    try {
      const keys = await callHost<string[]>("get_plain_custom_api_keys");
      if (keys.length > 0) {
        clearFallbackCustomKeys();
        return keys;
      }
      // One-time migration if user previously had keys only in legacy localStorage fallback
      const legacy = readFallbackCustomKeys();
      if (legacy.length > 0) {
        await callHost("save_custom_api_keys", { rawKeysText: legacy.join("\n") }).catch(() => {});
        clearFallbackCustomKeys();
        return legacy;
      }
      return [];
    } catch {
      return readFallbackCustomKeys();
    }
  },

  async proxyCustomHttp(payload: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<{ status: number; ok: boolean; bodyText: string }> {
    try {
      return await callHost<{ status: number; ok: boolean; bodyText: string }>(
        "proxy_custom_http",
        payload,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/未知接口命令|Failed to fetch|404/i.test(msg)) {
        throw err;
      }
      // Fallback to direct browser fetch if running against an older un-restarted Node host
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), payload.timeoutMs ?? 180000);
      try {
        const resp = await fetch(payload.url, {
          method: payload.method || "POST",
          headers: payload.headers,
          ...(payload.body !== undefined && (payload.method || "POST").toUpperCase() !== "GET"
            ? { body: payload.body }
            : {}),
          signal: controller.signal,
        });
        const bodyText = await resp.text();
        return { status: resp.status, ok: resp.ok, bodyText };
      } finally {
        clearTimeout(timer);
      }
    }
  },

  async fetchGeminiModels(draftKeysText = ""): Promise<{
    models: FetchedGeminiModelInfo[];
    usedMaskedKey: string;
    source: "ai_studio" | "vertex";
  }> {
    try {
      const batches = await callHost<
        Array<{
          source: "ai_studio" | "vertex";
          maskedKey: string;
          rawModels: Array<Record<string, unknown>>;
        }>
      >("fetch_gemini_models", { draftKeysText });

      const merged = new Map<string, FetchedGeminiModelInfo>();
      let firstKey = "";
      let firstSource: "ai_studio" | "vertex" = "ai_studio";
      for (const b of batches) {
        const norm = normalizeRawGoogleModels(b.rawModels, b.source);
        for (const m of norm) {
          if (!merged.has(m.id)) merged.set(m.id, m);
        }
        if (!firstKey && norm.length > 0) {
          firstKey = b.maskedKey;
          firstSource = b.source;
        }
      }
      if (merged.size > 0) {
        return {
          models: [...merged.values()],
          usedMaskedKey: firstKey,
          source: firstSource,
        };
      }
    } catch (serverErr) {
      // Fallback to direct client fetch if running without server endpoint or against an older server build
      const saved = await this.getPlainGeminiKeys().catch(() => []);
      const draft = parseGeminiKeysText(draftKeysText);
      const allKeys = [...new Set([...draft, ...saved])];
      if (allKeys.length === 0) throw serverErr;
      return fetchLatestGeminiModels({ apiKeys: allKeys });
    }
    throw new Error("未在所选账号下发现支持文本生成的 Gemini 模型");
  },

  async fetchPublicSheetXlsxBytes(spreadsheetId: string): Promise<Uint8Array> {
    const b64 = await callHost<string>("fetch_public_sheet_xlsx_base64", { spreadsheetId });
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  },

  appendDiagLog(line: string): Promise<{ ok: boolean }> {
    return callHost<{ ok: boolean }>("append_diag_log", { line });
  },

  getTokenUsageLedger(): Promise<TokenUsageLedgerData> {
    return callHost<TokenUsageLedgerData>("get_token_usage_ledger");
  },

  recordTokenUsage(delta: Required<TokenUsageDelta>): Promise<TokenUsageLedgerData> {
    return callHost<TokenUsageLedgerData>("record_token_usage", delta as unknown as Record<string, unknown>);
  },

  saveTokenUsagePricing(payload: {
    currency: "$" | "¥";
    pricingByModel: Record<string, ModelPricingRule>;
  }): Promise<TokenUsageLedgerData> {
    return callHost<TokenUsageLedgerData>("save_token_usage_pricing", payload);
  },

  clearTokenUsageLedger(): Promise<TokenUsageLedgerData> {
    return callHost<TokenUsageLedgerData>("clear_token_usage_ledger");
  },
};
