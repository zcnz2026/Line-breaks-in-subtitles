import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAuthStatus,
  clearOAuthSession,
  ensureValidAccessToken,
  openExternalUrl,
  runInteractiveOAuthLogin,
  saveClientJsonToVault,
} from "./oauth-bridge.mjs";
import { maskSecret, readVault, writeVault } from "./secret-store.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SESSION_TOKEN = crypto.randomBytes(24).toString("hex");

function getDistDir() {
  return process.env.WORKBENCH_DIST_DIR
    ? path.resolve(process.env.WORKBENCH_DIST_DIR)
    : path.resolve(__dirname, "..", "dist");
}

function getUserDataDir() {
  return path.resolve(process.env.WORKBENCH_USER_DATA_DIR || process.cwd());
}

function getPersistentAppDataDir() {
  if (process.env.WORKBENCH_USER_DATA_DIR) {
    return path.resolve(process.env.WORKBENCH_USER_DATA_DIR);
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "subtitle-linebreak");
  }
  if (process.platform === "darwin" && process.env.HOME) {
    return path.join(process.env.HOME, "Library", "Application Support", "subtitle-linebreak");
  }
  return getUserDataDir();
}

function getUsageStatsFilePath() {
  return path.join(getPersistentAppDataDir(), "usage-stats.json");
}

const FORBIDDEN_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PROXY_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_PUBLIC_XLSX_BYTES = 24 * 1024 * 1024;
const ALLOWED_PROXY_METHODS = new Set(["GET", "POST"]);
const BLOCKED_PROXY_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "fd00:ec2::254",
]);
const BLOCKED_PROXY_REQ_HEADERS = new Set([
  "host",
  "cookie",
  "x-workbench-token",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
]);

function createEmptyUsageLedger() {
  return {
    version: 1,
    currency: "$",
    pricingByModel: Object.create(null),
    buckets: Object.create(null),
  };
}

let cachedLedgerFile = "";
let cachedUsageLedger = null;
let usageLedgerWriteChain = Promise.resolve();
let diagLogWriteChain = Promise.resolve();
let ensuredLogDirPath = "";
let activeBoundPort = 0;

function copySafePlainMap(obj, maxEntries = 2000) {
  const out = Object.create(null);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (!k || k.length > 220 || FORBIDDEN_OBJ_KEYS.has(k)) continue;
    out[k] = v;
    count += 1;
    if (count >= maxEntries) break;
  }
  return out;
}

function sanitizeUsageLedger(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return createEmptyUsageLedger();
  return {
    version: 1,
    currency: parsed.currency === "¥" ? "¥" : "$",
    pricingByModel: copySafePlainMap(parsed.pricingByModel, 500),
    buckets: copySafePlainMap(parsed.buckets, 5000),
  };
}

async function readUsageLedgerAsync() {
  const file = getUsageStatsFilePath();
  if (cachedUsageLedger !== null && cachedLedgerFile === file) {
    return cachedUsageLedger;
  }
  try {
    const raw = (await fs.promises.readFile(file, "utf8")).trim();
    cachedLedgerFile = file;
    cachedUsageLedger = raw ? sanitizeUsageLedger(JSON.parse(raw)) : createEmptyUsageLedger();
    return cachedUsageLedger;
  } catch {
    cachedLedgerFile = file;
    cachedUsageLedger = createEmptyUsageLedger();
    return cachedUsageLedger;
  }
}

function persistUsageLedgerAsync(ledger) {
  const file = getUsageStatsFilePath();
  const clean = sanitizeUsageLedger(ledger);
  cachedLedgerFile = file;
  cachedUsageLedger = clean;
  const serializedJson = JSON.stringify(clean, null, 2);

  usageLedgerWriteChain = usageLedgerWriteChain
    .then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmpFile = `${file}.tmp`;
      await fs.promises.writeFile(tmpFile, serializedJson, "utf8");
      await fs.promises.rename(tmpFile, file);
    })
    .catch(() => {});

  return clean;
}

function redactDiagLogLine(rawLine) {
  return String(rawLine || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, "[REDACTED_TOKEN]")
    .replace(/\b1\/\/[0-9A-Za-z_-]{20,}/g, "[REDACTED_REFRESH_TOKEN]")
    .replace(/\bGOCSPX-[0-9A-Za-z_-]{15,}/g, "[REDACTED_CLIENT_SECRET]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]")
    .replace(/\bAQ\.[0-9A-Za-z._-]{20,}/g, "[REDACTED_VERTEX_KEY]")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}/g, "[REDACTED_CUSTOM_KEY]")
    .replace(/([?&](?:key|api_key|access_token|refresh_token|wb_token)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/("(?:client_secret|refresh_token|access_token|api_key)"\s*:\s*")[^"]+(")/gi, "$1[REDACTED]$2")
    .slice(0, 2000);
}

function assertSafeProxyTarget(rawUrl, boundPort) {
  const s = String(rawUrl || "").trim();
  if (!s || /[\r\n\0]/.test(s)) {
    throw new Error("自定义 API 地址包含非法字符");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("自定义 API 地址不是合法的 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("自定义 API 地址必须以 http:// 或 https:// 开头");
  }
  if (parsed.username || parsed.password) {
    throw new Error("自定义 API 地址不允许内嵌用户名或密码，请使用请求头鉴权");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    BLOCKED_PROXY_HOSTS.has(host) ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host === "metadata.google.internal."
  ) {
    throw new Error(`安全策略拦截：禁止代理访问云元数据或链路本地地址 (${host})`);
  }
  const effectivePort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
  if (isLoopback && boundPort > 0 && effectivePort === boundPort) {
    throw new Error("安全策略拦截：禁止自定义代理回环请求工作台自身端口");
  }
  return parsed;
}

function sanitizeProxyHeaders(rawHeaders) {
  const clean = {};
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) return clean;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k || "").trim();
    const val = String(v ?? "");
    if (!key || /[\r\n\0]/.test(key) || /[\r\n\0]/.test(val)) continue;
    if (BLOCKED_PROXY_REQ_HEADERS.has(key.toLowerCase())) continue;
    clean[key] = val;
  }
  return clean;
}

async function readResponseBytesWithLimit(resp, maxBytes, limitLabel) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(limitLabel);
    }
    return Buffer.from(ab);
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(limitLabel);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function isTrustedGoogleExportHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return (
    h === "docs.google.com" ||
    h === "drive.google.com" ||
    h.endsWith(".googleusercontent.com") ||
    h.endsWith(".googleapis.com") ||
    h.endsWith(".google.com")
  );
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

function cleanSingleKey(rawKey) {
  return String(rawKey || "")
    .trim()
    .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

function parseKeys(raw, minLen = 16) {
  return String(raw || "")
    .split(/[\r\n,;]+/)
    .map(cleanSingleKey)
    .filter((k) => k.length >= minLen);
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

async function fetchAiStudioModelCatalog(key) {
  const collected = [];
  let pageToken = "";
  for (let page = 0; page < 4; page += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
      const resp = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", "x-goog-api-key": key },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const rawText = await resp.text().catch(() => "");
        let detail = rawText.slice(0, 160);
        try {
          const j = JSON.parse(rawText);
          if (j?.error?.message) detail = j.error.message;
        } catch {
          // ignore
        }
        throw new Error(`HTTP ${resp.status}: ${detail}`);
      }
      const data = await resp.json();
      const list = data.models || data.publisherModels || [];
      collected.push(...list);
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    } finally {
      clearTimeout(timer);
    }
  }
  return collected;
}

/**
 * Pure Vertex AI Express Mode keys (`AQ....` bound only to aiplatform.googleapis.com) cannot call
 * `GET /v1beta1/publishers/google/models` because GCP Model Garden list requires OAuth2 IAM tokens.
 * For those keys, we verify live model availability via zero-cost parallel `:countTokens` probes.
 */
async function probeVertexExpressModels(key) {
  const encKey = encodeURIComponent(key);
  let lastProbeErr = "";
  const results = await Promise.all(
    VERTEX_PROBE_MODEL_CANDIDATES.map(async (modelId) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const url = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encodeURIComponent(modelId)}:countTokens?key=${encKey}`;
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "ok" }] }],
          }),
          signal: controller.signal,
        });
        if (resp.ok) {
          return {
            name: `publishers/google/models/${modelId}`,
            displayName: modelId,
            supportedActions: ["generateContent"],
          };
        }
        const rawText = await resp.text().catch(() => "");
        try {
          const j = JSON.parse(rawText);
          if (j?.error?.message) lastProbeErr = `HTTP ${resp.status}: ${j.error.message}`;
        } catch {
          if (!lastProbeErr && rawText) lastProbeErr = `HTTP ${resp.status}: ${rawText.slice(0, 140)}`;
        }
        return null;
      } catch (err) {
        if (!lastProbeErr) lastProbeErr = err instanceof Error ? err.message : String(err);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const available = results.filter(Boolean);
  if (available.length === 0 && lastProbeErr) {
    throw new Error(lastProbeErr);
  }
  return available;
}

async function fetchModelsFromGoogle(keys) {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error("请先添加至少一个 Gemini API Key（支持免费/付费 AIza... 或 AQ.... 密钥）再拉取最新模型列表");
  }

  const probeKeys = [];
  const firstAiza = keys.find((k) => !k.startsWith("AQ."));
  const firstAq = keys.find((k) => k.startsWith("AQ."));
  if (firstAiza) probeKeys.push(firstAiza);
  if (firstAq) probeKeys.push(firstAq);
  for (const k of keys) {
    if (!probeKeys.includes(k) && probeKeys.length < 4) probeKeys.push(k);
  }

  const batches = [];
  let lastError = "";
  for (const key of probeKeys) {
    try {
      // Always try Gemini Developer API (generativelanguage.googleapis.com) FIRST:
      // Both classic AIza... keys AND 2026 Google AI Studio AQ.... keys (free & paid) work directly here!
      const glModels = await fetchAiStudioModelCatalog(key);
      if (glModels.length > 0) {
        batches.push({
          source: "ai_studio",
          maskedKey: maskSecret(key),
          rawModels: glModels,
        });
        continue;
      }
    } catch (glErr) {
      const glMsg = glErr instanceof Error ? glErr.message : String(glErr);
      lastError = glMsg;

      // Fallback for pure Vertex AI Express AQ.... keys where generativelanguage rejects the key
      if (key.startsWith("AQ.")) {
        try {
          const vertexModels = await probeVertexExpressModels(key);
          if (vertexModels.length > 0) {
            batches.push({
              source: "vertex",
              maskedKey: maskSecret(key),
              rawModels: vertexModels,
            });
            continue;
          }
        } catch (vErr) {
          const vMsg = vErr instanceof Error ? vErr.message : String(vErr);
          if (!/Agent Platform API has not been used|API keys are not supported/i.test(vMsg)) {
            lastError = vMsg;
          }
        }
      }
    }
  }

  if (batches.length === 0) {
    throw new Error(`拉取最新模型列表失败${lastError ? `（${lastError}）` : ""}，请检查网络或 API Key 是否有效`);
  }

  return batches;
}

async function dispatchApi(cmd, body) {
  if (cmd === "get_auth_status") {
    return buildAuthStatus(readVault());
  }
  if (cmd === "save_oauth_client_json") {
    return saveClientJsonToVault(String(body.rawJson || ""));
  }
  if (cmd === "start_oauth_login") {
    return runInteractiveOAuthLogin();
  }
  if (cmd === "logout_oauth") {
    return clearOAuthSession();
  }
  if (cmd === "get_valid_access_token") {
    return ensureValidAccessToken();
  }
  if (cmd === "get_gemini_key_summary") {
    const keys = readVault().geminiKeys || [];
    return { count: keys.length, maskedKeys: keys.map(maskSecret) };
  }
  if (cmd === "save_gemini_keys") {
    const keys = parseKeys(body.rawKeysText);
    const vault = readVault();
    vault.geminiKeys = keys;
    writeVault(vault);
    return { count: keys.length, maskedKeys: keys.map(maskSecret) };
  }
  if (cmd === "get_plain_gemini_keys") {
    return readVault().geminiKeys || [];
  }
  if (cmd === "get_custom_api_key_summary") {
    const keys = readVault().customApiKeys || [];
    return { count: keys.length, maskedKeys: keys.map(maskSecret) };
  }
  if (cmd === "save_custom_api_keys") {
    const keys = parseKeys(body.rawKeysText, 3);
    const vault = readVault();
    vault.customApiKeys = keys;
    writeVault(vault);
    return { count: keys.length, maskedKeys: keys.map(maskSecret) };
  }
  if (cmd === "get_plain_custom_api_keys") {
    return readVault().customApiKeys || [];
  }
  if (cmd === "proxy_custom_http") {
    let currentParsed = assertSafeProxyTarget(body.url, activeBoundPort);
    const method = String(body.method || "POST").toUpperCase();
    if (!ALLOWED_PROXY_METHODS.has(method)) {
      throw new Error(`自定义 API 代理仅允许 GET / POST 方法，已拒绝 ${method}`);
    }
    let reqHeaders = sanitizeProxyHeaders(body.headers);
    const reqBody = typeof body.body === "string" ? body.body : undefined;
    const timeoutMs = Math.max(5000, Math.min(300000, Number(body.timeoutMs) || 180000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let resp;
      for (let hop = 0; hop <= 3; hop += 1) {
        resp = await fetch(currentParsed.toString(), {
          method,
          headers: reqHeaders,
          ...(reqBody !== undefined && method !== "GET" ? { body: reqBody } : {}),
          redirect: "manual",
          signal: controller.signal,
        });
        const isRedirect = resp.status >= 300 && resp.status < 400 && resp.headers.get("location");
        if (!isRedirect) break;
        if (hop === 3) {
          throw new Error("自定义 API 重定向次数过多（最多允许 3 次）");
        }
        const nextUrl = new URL(resp.headers.get("location"), currentParsed).toString();
        const nextParsed = assertSafeProxyTarget(nextUrl, activeBoundPort);
        // Strip credentials if redirect crosses origin
        if (nextParsed.origin !== currentParsed.origin) {
          const stripped = {};
          for (const [k, v] of Object.entries(reqHeaders)) {
            const low = k.toLowerCase();
            if (low === "authorization" || low === "x-goog-api-key" || low === "api-key") continue;
            stripped[k] = v;
          }
          reqHeaders = stripped;
        }
        currentParsed = nextParsed;
      }
      const buf = await readResponseBytesWithLimit(
        resp,
        MAX_PROXY_RESPONSE_BYTES,
        "自定义 API 响应体积超过 16MB 安全上限",
      );
      return {
        status: resp.status,
        ok: resp.ok,
        bodyText: buf.toString("utf8"),
      };
    } catch (err) {
      if (controller.signal.aborted) {
        return {
          status: 504,
          ok: false,
          bodyText: JSON.stringify({ error: { message: `自定义 API 请求超时 (${timeoutMs}ms)` } }),
        };
      }
      if (err instanceof Error && err.message.startsWith("安全策略拦截")) {
        throw err;
      }
      return {
        status: 503,
        ok: false,
        bodyText: JSON.stringify({
          error: {
            message: `无法连接自定义 API (${currentParsed.origin}${currentParsed.pathname}): ${err instanceof Error ? err.message : String(err)}`,
          },
        }),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  if (cmd === "fetch_gemini_models") {
    const extraKeys = parseKeys(body.draftKeysText);
    const savedKeys = readVault().geminiKeys || [];
    const mergedKeys = [...new Set([...extraKeys, ...savedKeys])];
    return fetchModelsFromGoogle(mergedKeys);
  }
  if (cmd === "fetch_public_sheet_xlsx_base64") {
    const sid = String(body.spreadsheetId || "").trim();
    if (!/^[A-Za-z0-9_-]{15,80}$/.test(sid)) {
      throw new Error("无效的 Google 表格 ID");
    }
    const exportUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sid)}/export?format=xlsx`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let resp;
    try {
      resp = await fetch(exportUrl, { redirect: "follow", signal: controller.signal });
      if (resp.url) {
        const finalHost = new URL(resp.url).hostname;
        if (!isTrustedGoogleExportHost(finalHost)) {
          throw new Error(`安全策略拦截：导出重定向到了非 Google 域名 (${finalHost})`);
        }
      }
      if (!resp.ok) {
        throw new Error(`无法匿名导出该表格 (HTTP ${resp.status})，请在右上角「设置」登录 Google OAuth 授权账号`);
      }
      const ct = resp.headers.get("content-type") || "";
      if (ct.includes("text/html")) {
        throw new Error("该 Google 表格未开启公开链接查看权限，请在右上角「设置」登录已授权的 Google 账号");
      }
      const buf = await readResponseBytesWithLimit(
        resp,
        MAX_PUBLIC_XLSX_BYTES,
        "Google 表格导出体积超过 24MB 上限",
      );
      return buf.toString("base64");
    } finally {
      clearTimeout(timer);
    }
  }
  if (cmd === "append_diag_log") {
    const logDir = path.join(getUserDataDir(), "logs");
    const rawLines = Array.isArray(body.lines)
      ? body.lines
      : body.line !== undefined
        ? [body.line]
        : [];
    if (rawLines.length > 0) {
      const payload = `${rawLines.map(redactDiagLogLine).join("\n")}\n`;
      diagLogWriteChain = diagLogWriteChain
        .then(async () => {
          if (ensuredLogDirPath !== logDir) {
            await fs.promises.mkdir(logDir, { recursive: true });
            ensuredLogDirPath = logDir;
          }
          await fs.promises.appendFile(path.join(logDir, "workbench.log"), payload, "utf8");
        })
        .catch(() => {});
    }
    return { ok: true };
  }
  if (cmd === "get_token_usage_ledger") {
    const ledger = await readUsageLedgerAsync();
    return { ...ledger, storagePath: getUsageStatsFilePath() };
  }
  if (cmd === "record_token_usage") {
    const ledger = await readUsageLedgerAsync();
    const rawItems = Array.isArray(body.deltas) ? body.deltas : [body];
    const items = rawItems.slice(0, 200);
    for (const d of items) {
      if (!d || typeof d !== "object") continue;
      const date = String(d.date || "").trim();
      const providerMode =
        d.providerMode === "openai_compatible" || d.providerMode === "gemini_custom_url"
          ? d.providerMode
          : "gemini_official";
      const model = (String(d.model || "unknown").trim() || "unknown").slice(0, 140);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const key = `${date}::${providerMode}::${model}`;
      if (FORBIDDEN_OBJ_KEYS.has(key)) continue;
      const prev = Object.prototype.hasOwnProperty.call(ledger.buckets, key)
        ? ledger.buckets[key]
        : {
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
      const addCalls = Math.max(0, Math.trunc(Number(d.calls) || 0));
      const addIn = Math.max(0, Math.trunc(Number(d.inputTokens) || 0));
      const addOut = Math.max(0, Math.trunc(Number(d.outputTokens) || 0));
      const addThought = Math.max(0, Math.trunc(Number(d.thoughtTokens) || 0));
      const addCached = Math.max(0, Math.trunc(Number(d.cachedInputTokens) || 0));
      const addTotal = Math.max(addIn + addOut, Math.trunc(Number(d.totalTokens) || 0));
      const addEst = Math.max(0, Math.trunc(Number(d.estimatedCalls) || 0));
      ledger.buckets[key] = {
        date,
        providerMode,
        model,
        calls: prev.calls + addCalls,
        inputTokens: prev.inputTokens + addIn,
        outputTokens: prev.outputTokens + addOut,
        thoughtTokens: prev.thoughtTokens + addThought,
        cachedInputTokens: prev.cachedInputTokens + addCached,
        totalTokens: prev.totalTokens + addTotal,
        estimatedCalls: prev.estimatedCalls + addEst,
        updatedAt: Date.now(),
      };
    }
    const saved = persistUsageLedgerAsync(ledger);
    return { ...saved, storagePath: getUsageStatsFilePath() };
  }
  if (cmd === "save_token_usage_pricing") {
    const ledger = await readUsageLedgerAsync();
    if (body.currency === "¥" || body.currency === "$") {
      ledger.currency = body.currency;
    }
    if (body.pricingByModel && typeof body.pricingByModel === "object" && !Array.isArray(body.pricingByModel)) {
      const cleaned = Object.create(null);
      let count = 0;
      for (const [mKey, rule] of Object.entries(body.pricingByModel)) {
        const safeKey = String(mKey || "").trim().slice(0, 140);
        if (!safeKey || FORBIDDEN_OBJ_KEYS.has(safeKey)) continue;
        if (!rule || typeof rule !== "object") continue;
        const inP = Number(rule.inputPerMillion);
        const outP = Number(rule.outputPerMillion);
        if (Number.isFinite(inP) && Number.isFinite(outP) && inP >= 0 && outP >= 0) {
          cleaned[safeKey] = {
            inputPerMillion: inP,
            outputPerMillion: outP,
          };
          count += 1;
          if (count >= 500) break;
        }
      }
      ledger.pricingByModel = cleaned;
    }
    const saved = persistUsageLedgerAsync(ledger);
    return { ...saved, storagePath: getUsageStatsFilePath() };
  }
  if (cmd === "clear_token_usage_ledger") {
    const ledger = await readUsageLedgerAsync();
    ledger.buckets = Object.create(null);
    const saved = persistUsageLedgerAsync(ledger);
    return { ...saved, storagePath: getUsageStatsFilePath() };
  }
  throw new Error(`未知接口命令: ${cmd}`);
}

function launchNativeLikeWindow(url) {
  if (process.argv.includes("--no-open")) return;
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    ];
    for (const bin of candidates) {
      if (fs.existsSync(bin)) {
        spawn(bin, [`--app=${url}`, "--window-size=1420,880"], {
          detached: true,
          stdio: "ignore",
        }).unref();
        return;
      }
    }
  } else if (process.platform === "darwin") {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (fs.existsSync(chrome)) {
      spawn(chrome, [`--app=${url}`, "--window-size=1420,880"], {
        detached: true,
        stdio: "ignore",
      }).unref();
      return;
    }
  }
  openExternalUrl(url);
}

const MAX_API_BODY_BYTES = 2 * 1024 * 1024;

function isTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const BASE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function isAllowedLocalHost(hostHeader, boundPort) {
  if (!hostHeader) return false;
  const normalized = String(hostHeader).trim().toLowerCase();
  if (!boundPort) {
    return /^127\.0\.0\.1(?::\d+)?$/.test(normalized) || /^localhost(?::\d+)?$/.test(normalized);
  }
  if (boundPort === 80 && (normalized === "127.0.0.1" || normalized === "localhost")) {
    return true;
  }
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
}

function isAllowedLocalOrigin(originHeader, boundPort) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== "http:") return false;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return false;
    if (boundPort > 0 && Number(u.port || 80) !== boundPort) return false;
    return true;
  } catch {
    return false;
  }
}

export async function startWorkbenchServer(opts = {}) {
  const isDev = opts.isDev !== undefined ? Boolean(opts.isDev) : process.argv.includes("--dev");
  const shouldOpenBrowser = opts.openBrowser !== undefined ? Boolean(opts.openBrowser) : true;
  const distDir = getDistDir();
  const realDistDir = await fs.promises.realpath(distDir).catch(() => distDir);

  let vite = null;
  if (isDev) {
    const { createServer: createViteServer } = await import("vite");
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
  }

  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    // Reject DNS rebinding attempts where Host header does not match our exact loopback listener
    if (!isAllowedLocalHost(req.headers.host, boundPort)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...BASE_SECURITY_HEADERS });
      res.end("Forbidden Host");
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname.startsWith("/api/") && req.method === "POST") {
      if (
        !isAllowedLocalOrigin(req.headers.origin, boundPort) ||
        !isTokenEqual(req.headers["x-workbench-token"], SESSION_TOKEN)
      ) {
        res.writeHead(403, { "Content-Type": "application/json", ...BASE_SECURITY_HEADERS });
        res.end(
          JSON.stringify({
            ok: false,
            error: "本地会话令牌或来源校验不匹配，请刷新工作台页面",
          }),
        );
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      for await (const ch of req) {
        totalBytes += ch.length;
        if (totalBytes > MAX_API_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json", ...BASE_SECURITY_HEADERS });
          res.end(JSON.stringify({ ok: false, error: "请求体过大" }));
          return;
        }
        chunks.push(ch);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      try {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const cmd = url.pathname.slice("/api/".length);
        const result = await dispatchApi(cmd, body);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...BASE_SECURITY_HEADERS,
        });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(400, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...BASE_SECURITY_HEADERS,
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return;
    }

    if (vite) {
      vite.middlewares(req, res);
      return;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", ...BASE_SECURITY_HEADERS });
      res.end("Bad Request");
      return;
    }
    if (decodedPathname.includes("\0")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", ...BASE_SECURITY_HEADERS });
      res.end("Bad Request");
      return;
    }

    const relPath = decodedPathname === "/" ? "index.html" : decodedPathname.replace(/^\/+/, "");
    const safePath = path.resolve(distDir, relPath);
    const relFromDist = path.relative(distDir, safePath);
    const insideDist = !relFromDist.startsWith("..") && !path.isAbsolute(relFromDist);

    let targetFile = safePath;
    let stat = null;
    if (insideDist) {
      const realTarget = await fs.promises.realpath(safePath).catch(() => null);
      if (realTarget) {
        const relReal = path.relative(realDistDir, realTarget);
        if (!relReal.startsWith("..") && !path.isAbsolute(relReal)) {
          targetFile = realTarget;
          stat = await fs.promises.stat(realTarget).catch(() => null);
        }
      }
    }
    if (!stat || stat.isDirectory()) {
      const indexFile = path.join(distDir, "index.html");
      const indexBuf = await fs.promises.readFile(indexFile).catch(() => null);
      if (indexBuf) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...BASE_SECURITY_HEADERS,
        });
        res.end(indexBuf);
        return;
      }
      res.writeHead(404, BASE_SECURITY_HEADERS);
      res.end("Not found");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const headers = {
      "Content-Type": MIME_MAP[ext] || "application/octet-stream",
      ...BASE_SECURITY_HEADERS,
    };
    if (ext === ".html") {
      headers["Cache-Control"] = "no-store";
    }
    const fileBuf = await fs.promises.readFile(targetFile).catch(() => null);
    if (!fileBuf) {
      res.writeHead(404, BASE_SECURITY_HEADERS);
      res.end("Not found");
      return;
    }
    res.writeHead(200, headers);
    res.end(fileBuf);
  });

  const requestedPort = Number(process.env.PORT || 0);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      const addr = server.address();
      boundPort = addr.port;
      activeBoundPort = addr.port;
      const launchUrl = `http://127.0.0.1:${addr.port}/?wb_token=${SESSION_TOKEN}`;
      if (!isDev && !shouldOpenBrowser && !process.argv.includes("--no-open")) {
        console.log(`字幕断行工作台已启动: http://127.0.0.1:${addr.port}/ (会话令牌已隐藏)`);
      } else {
        console.log(`字幕断行工作台已启动: ${launchUrl}`);
      }
      if (shouldOpenBrowser) {
        launchNativeLikeWindow(launchUrl);
      }
      resolve({ server, url: launchUrl, port: addr.port });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startWorkbenchServer().catch((err) => {
    console.error("启动失败:", err);
    process.exit(1);
  });
}
