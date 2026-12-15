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

function createEmptyUsageLedger() {
  return {
    version: 1,
    currency: "$",
    pricingByModel: {},
    buckets: {},
  };
}

let cachedLedgerFile = "";
let cachedUsageLedger = null;
let usageLedgerWriteChain = Promise.resolve();
let diagLogWriteChain = Promise.resolve();
let ensuredLogDirPath = "";

function sanitizeUsageLedger(parsed) {
  if (!parsed || typeof parsed !== "object") return createEmptyUsageLedger();
  return {
    version: 1,
    currency: parsed.currency === "¥" ? "¥" : "$",
    pricingByModel:
      parsed.pricingByModel && typeof parsed.pricingByModel === "object"
        ? parsed.pricingByModel
        : {},
    buckets: parsed.buckets && typeof parsed.buckets === "object" ? parsed.buckets : {},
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
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, "[REDACTED_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]")
    .replace(/\bAQ\.[0-9A-Za-z._-]{20,}/g, "[REDACTED_VERTEX_KEY]")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}/g, "[REDACTED_CUSTOM_KEY]")
    .slice(0, 2000);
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
    const rawUrl = String(body.url || "").trim();
    if (!/^https?:\/\//i.test(rawUrl)) {
      throw new Error("自定义 API 地址必须以 http:// 或 https:// 开头");
    }
    const method = String(body.method || "POST").toUpperCase();
    const reqHeaders =
      body.headers && typeof body.headers === "object"
        ? { ...body.headers }
        : {};
    const reqBody = typeof body.body === "string" ? body.body : undefined;
    const timeoutMs = Math.max(5000, Math.min(300000, Number(body.timeoutMs) || 180000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(rawUrl, {
        method,
        headers: reqHeaders,
        ...(reqBody !== undefined && method !== "GET" ? { body: reqBody } : {}),
        signal: controller.signal,
      });
      const bodyText = await resp.text();
      return {
        status: resp.status,
        ok: resp.ok,
        bodyText,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        return {
          status: 504,
          ok: false,
          bodyText: JSON.stringify({ error: { message: `自定义 API 请求超时 (${timeoutMs}ms)` } }),
        };
      }
      return {
        status: 503,
        ok: false,
        bodyText: JSON.stringify({
          error: {
            message: `无法连接自定义 API (${rawUrl}): ${err instanceof Error ? err.message : String(err)}`,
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
    const resp = await fetch(exportUrl, { redirect: "follow" });
    if (!resp.ok) {
      throw new Error(`无法匿名导出该表格 (HTTP ${resp.status})，请在右上角「设置」登录 Google OAuth 授权账号`);
    }
    const ct = resp.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      throw new Error("该 Google 表格未开启公开链接查看权限，请在右上角「设置」登录已授权的 Google 账号");
    }
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > 24 * 1024 * 1024) {
      throw new Error("Google 表格导出体积超过 24MB 上限");
    }
    return Buffer.from(ab).toString("base64");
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
    const items = Array.isArray(body.deltas) ? body.deltas : [body];
    for (const d of items) {
      if (!d || typeof d !== "object") continue;
      const date = String(d.date || "").trim();
      const providerMode =
        d.providerMode === "openai_compatible" || d.providerMode === "gemini_custom_url"
          ? d.providerMode
          : "gemini_official";
      const model = String(d.model || "unknown").trim() || "unknown";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const key = `${date}::${providerMode}::${model}`;
      const prev = ledger.buckets[key] || {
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
    if (body.pricingByModel && typeof body.pricingByModel === "object") {
      const cleaned = {};
      for (const [mKey, rule] of Object.entries(body.pricingByModel)) {
        if (!rule || typeof rule !== "object") continue;
        const inP = Number(rule.inputPerMillion);
        const outP = Number(rule.outputPerMillion);
        if (Number.isFinite(inP) && Number.isFinite(outP) && inP >= 0 && outP >= 0) {
          cleaned[String(mKey).trim()] = {
            inputPerMillion: inP,
            outputPerMillion: outP,
          };
        }
      }
      ledger.pricingByModel = cleaned;
    }
    const saved = persistUsageLedgerAsync(ledger);
    return { ...saved, storagePath: getUsageStatsFilePath() };
  }
  if (cmd === "clear_token_usage_ledger") {
    const ledger = await readUsageLedgerAsync();
    ledger.buckets = {};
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

function isAllowedLocalOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

export async function startWorkbenchServer(opts = {}) {
  const isDev = opts.isDev !== undefined ? Boolean(opts.isDev) : process.argv.includes("--dev");
  const shouldOpenBrowser = opts.openBrowser !== undefined ? Boolean(opts.openBrowser) : true;
  const distDir = getDistDir();

  let vite = null;
  if (isDev) {
    const { createServer: createViteServer } = await import("vite");
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname.startsWith("/api/") && req.method === "POST") {
      if (
        !isAllowedLocalOrigin(req.headers.origin) ||
        !isTokenEqual(req.headers["x-workbench-token"], SESSION_TOKEN)
      ) {
        res.writeHead(403, { "Content-Type": "application/json" });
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
          res.writeHead(413, { "Content-Type": "application/json" });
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
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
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

    const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const safePath = path.resolve(distDir, relPath);
    const relFromDist = path.relative(distDir, safePath);
    const insideDist = !relFromDist.startsWith("..") && !path.isAbsolute(relFromDist);

    let targetFile = safePath;
    let stat = null;
    if (insideDist) {
      stat = await fs.promises.stat(safePath).catch(() => null);
    }
    if (!stat || stat.isDirectory()) {
      const indexFile = path.join(distDir, "index.html");
      const indexBuf = await fs.promises.readFile(indexFile).catch(() => null);
      if (indexBuf) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(indexBuf);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const headers = { "Content-Type": MIME_MAP[ext] || "application/octet-stream" };
    if (ext === ".html") {
      headers["Cache-Control"] = "no-store";
    }
    const fileBuf = await fs.promises.readFile(targetFile).catch(() => null);
    if (!fileBuf) {
      res.writeHead(404);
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
      const launchUrl = `http://127.0.0.1:${addr.port}/?wb_token=${SESSION_TOKEN}`;
      console.log(`字幕断行工作台已启动: ${launchUrl}`);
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
