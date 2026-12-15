import {
  DEFAULT_GEMINI_MODEL_ID,
  DEFAULT_GEMINI_THINKING_LEVEL,
  fetchCustomOpenAiModels,
  GeminiPoolClient,
  getActiveGeminiModelList,
  loadCachedFetchedModels,
  parseCustomApiKeysText,
  parseGeminiKeysText,
  resolveNativeMaxOutputTokens,
  saveCachedFetchedModels,
} from "../ai/gemini-client";
import {
  getKeyUsageView,
  getTotalTodayCallsSummary,
  isPaidOnlyGeminiModel,
  type KeyUsageView,
  resetTodayKeyUsage,
  resolveModelFreeDailyQuota,
  resolveModelFreeRateBadge,
  resolveModelOptimalBatchSize,
  setBatchKeyTierPrefs,
  setKeyTierPref,
} from "../ai/key-usage-store";
import { hostBridge } from "../platform/bridge";
import type {
  AiProviderMode,
  GeminiKeyTier,
  GeminiModelId,
  GeminiThinkingLevel,
  KeyRotationStrategy,
} from "../types/config";
import { icons } from "./icons";
import { notifyStateChanged, schedulePersistWorkbenchPrefs, store } from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatFetchedTime(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return "";
  }
}

function renderKeyHealthBadge(view: KeyUsageView): string {
  switch (view.lastStatus) {
    case "ok": {
      const lat = view.lastLatencyMs ? ` (${view.lastLatencyMs}ms)` : "";
      return `<span class="settings-status-pill pill-ok">✓ 可用${esc(lat)}</span>`;
    }
    case "invalid": {
      const isBilling = /结算|billing/i.test(view.lastError || "");
      return `<span class="settings-status-pill pill-err">${isBilling ? "✗ 403 未开结算" : "✗ 密钥无效"}</span>`;
    }
    case "quota_full":
      return `<span class="settings-status-pill pill-err">今日已满</span>`;
    case "rate_limited":
      return `<span class="settings-status-pill pill-warn">⚠ 429 限流</span>`;
    case "error":
      return `<span class="settings-status-pill pill-warn">⚠ 异常</span>`;
    default:
      return `<span class="settings-status-pill pill-muted">待检测</span>`;
  }
}

function renderKeyTierButton(idx: number, _rawKey: string, view: KeyUsageView): string {
  const isPaid = view.effectiveTier === "paid";
  return `<button
    type="button"
    class="seg-option"
    data-toggle-tier-idx="${idx}"
    title="点击切换该密钥的计费层级（免费 Key 按所选模型每日真实限额保护并自动轮换；付费绑卡 Key 不设每日上限）"
    style="font-weight:600;color:${isPaid ? "var(--accent-primary, #0e5a6d)" : "var(--text-secondary)"}"
  >${isPaid ? "💳 付费 Key（点此切免费）" : "🆓 免费 Key（点此切付费）"}</button>`;
}

function renderKeyQuotaBadge(view: KeyUsageView): string {
  if (view.effectiveTier === "paid") {
    return `<span class="settings-status-pill pill-info">今日 ${view.callsToday} 次 · 不限额</span>`;
  }
  if (view.limit <= 0) {
    return `<span class="settings-status-pill pill-warn" title="所选模型在免费层额度为 0；若该密钥已绑卡，请点左侧标为付费 Key">免费层 0 次（需付费）</span>`;
  }
  const cls =
    view.callsToday >= view.limit
      ? "pill-err"
      : view.callsToday >= Math.round(view.limit * 0.8)
        ? "pill-warn"
        : "pill-info";
  return `<span class="settings-status-pill ${cls}">今日 ${view.callsToday} / ${view.limit} 次</span>`;
}

export function mountAuthDialogs(root: HTMLElement): {
  openOAuthDialog: () => void;
  openGeminiDialog: () => void;
} {
  const oauthDialog = document.createElement("dialog");
  oauthDialog.id = "dlg-oauth";
  oauthDialog.setAttribute("aria-labelledby", "dlg-oauth-title");
  oauthDialog.setAttribute("closedby", "any");

  const geminiDialog = document.createElement("dialog");
  geminiDialog.id = "dlg-gemini";
  geminiDialog.className = "dialog-wide";
  geminiDialog.setAttribute("aria-labelledby", "dlg-gemini-title");
  geminiDialog.setAttribute("closedby", "any");

  root.append(oauthDialog, geminiDialog);

  for (const dlg of [oauthDialog, geminiDialog]) {
    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
      notifyStateChanged();
    });
  }

  let geminiRenderSeq = 0;
  let forceCustomModelInput = false;
  let addKeyTierChoice: GeminiKeyTier = "auto";
  let isFetchingModels = false;

  const renderOAuthContent = (statusMsg = "", isErr = false) => {
    const a = store.auth;
    oauthDialog.innerHTML = `
      <div class="dialog-header">
        <h2 id="dlg-oauth-title" class="dialog-title">Google OAuth 2.0 桌面授权配置</h2>
        <button type="button" class="seg-option" data-close-dlg aria-label="关闭窗口">${icons.close}</button>
      </div>
      <div class="dialog-body">
        ${
          statusMsg
            ? `<div class="notice-bar ${isErr ? "notice-error" : "notice-info"}" style="border-radius:8px">${esc(statusMsg)}</div>`
            : ""
        }
        <div class="field-group">
          <span class="field-label">第一步：加载 OAuth 2.0 客户端 JSON 文件</span>
          <span class="field-hint">
            当前状态：${a.hasClientJson ? `已载入客户端凭据 (${esc(a.clientIdMasked)})` : "尚未加载 .json 文件"}
          </span>
          <label class="file-dropzone">
            ${icons.upload}
            <span>点击选择或拖入从 Google Cloud 下载的 OAuth 2.0 客户端 <code>.json</code> 文件</span>
            <input id="inp-oauth-file" type="file" accept=".json,application/json" hidden />
          </label>
        </div>

        <div class="field-group">
          <span class="field-label">第二步：使用有表格权限的 Google 邮箱登录授权</span>
          <span class="field-hint">
            ${
              a.authorized
                ? `当前已授权邮箱：${esc(a.email || "已连接")}（凭据已在本机系统 DPAPI / 钥匙串加密保存，自动续期）`
                : "点击下方按钮将打开系统浏览器完成授权，之后可直接读写 Google 表格并在原表新建 _已断行。"
            }
          </span>
          <div style="display:flex;gap:0.6rem;flex-wrap:wrap;margin-block-start:0.25rem">
            <button type="button" id="btn-do-oauth-login" class="btn btn-primary" ${!a.hasClientJson ? "disabled" : ""}>
              ${icons.shieldCheck}
              <span>${a.authorized ? "重新登录 / 切换 Google 账号" : "打开浏览器登录 Google 账号"}</span>
            </button>
            ${
              a.authorized
                ? `<button type="button" id="btn-do-oauth-logout" class="btn">退出当前授权</button>`
                : ""
            }
          </div>
        </div>
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn" data-close-dlg autofocus>完成</button>
      </div>
    `;

    oauthDialog.querySelectorAll("[data-close-dlg]").forEach((b) =>
      b.addEventListener("click", () => oauthDialog.close()),
    );

    const fileInp = oauthDialog.querySelector<HTMLInputElement>("#inp-oauth-file");
    fileInp?.addEventListener("change", async () => {
      const f = fileInp.files?.[0];
      if (!f) return;
      try {
        const text = await f.text();
        store.auth = await hostBridge.saveOAuthClientJson(text);
        notifyStateChanged();
        renderOAuthContent("OAuth 2.0 客户端 JSON 加载成功，请点击下方按钮登录邮箱。");
      } catch (err) {
        renderOAuthContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    const dropzone = oauthDialog.querySelector<HTMLElement>(".file-dropzone");
    dropzone?.addEventListener("dragover", (e) => e.preventDefault());
    dropzone?.addEventListener("drop", async (e) => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      try {
        const text = await f.text();
        store.auth = await hostBridge.saveOAuthClientJson(text);
        notifyStateChanged();
        renderOAuthContent("OAuth 2.0 客户端 JSON 加载成功，请点击下方按钮登录邮箱。");
      } catch (err) {
        renderOAuthContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    oauthDialog
      .querySelector("#btn-do-oauth-login")
      ?.addEventListener("click", async () => {
        renderOAuthContent("正在打开系统浏览器，请在浏览器中完成 Google 邮箱登录授权...");
        try {
          store.auth = await hostBridge.startOAuthLogin();
          notifyStateChanged();
          renderOAuthContent(`授权成功！已连接邮箱 ${store.auth.email || "Google 账号"}。`);
        } catch (err) {
          renderOAuthContent(err instanceof Error ? err.message : String(err), true);
        }
      });

    oauthDialog
      .querySelector("#btn-do-oauth-logout")
      ?.addEventListener("click", async () => {
        store.auth = await hostBridge.logoutOAuth();
        notifyStateChanged();
        renderOAuthContent("已退出当前 Google 授权会话。");
      });
  };

  const renderGeminiContent = async (statusMsg = "", isErr = false) => {
    const seq = ++geminiRenderSeq;
    const prevDraft =
      geminiDialog.querySelector<HTMLTextAreaElement>("#txt-gemini-keys")?.value ?? "";
    const prevCustomDraft =
      geminiDialog.querySelector<HTMLTextAreaElement>("#txt-custom-api-keys")?.value ?? "";

    let plainKeys: string[] = [];
    let plainCustomKeys: string[] = [];
    try {
      [plainKeys, plainCustomKeys] = await Promise.all([
        hostBridge.getPlainGeminiKeys().catch(() => []),
        hostBridge.getPlainCustomApiKeys().catch(() => []),
      ]);
    } catch {
      plainKeys = [];
      plainCustomKeys = [];
    }
    if (seq !== geminiRenderSeq) return;

    const providerMode = store.aiProviderMode;
    const isOpenAiMode = providerMode === "openai_compatible";
    const isGeminiProxyMode = providerMode === "gemini_custom_url";
    const isOfficialMode = providerMode === "gemini_official";

    const maskedList = store.geminiSummary.maskedKeys;
    const keyCount = Math.max(maskedList.length, plainKeys.length);
    const customMaskedList = store.customApiKeySummary.maskedKeys;
    const customKeyCount = Math.max(customMaskedList.length, plainCustomKeys.length);
    const paidUnlimited = store.geminiPaidUnlimited;

    const activePerKeyQuota = resolveModelFreeDailyQuota(store.geminiModel);
    const activeBatchSize = resolveModelOptimalBatchSize(store.geminiModel, paidUnlimited);

    const usageByIdx: KeyUsageView[] = Array.from({ length: keyCount }, (_, idx) => {
      const raw = plainKeys[idx];
      if (raw) return getKeyUsageView(raw, paidUnlimited, undefined, store.geminiModel);
      return {
        fingerprint: `idx_${idx}`,
        tierPref: "auto",
        effectiveTier: paidUnlimited ? "paid" : "free",
        callsToday: 0,
        successToday: 0,
        limit: activePerKeyQuota,
        remaining: activePerKeyQuota,
        lastStatus: "untested",
      };
    });

    const invalidCount = usageByIdx.filter((u) => u.lastStatus === "invalid").length;
    const quotaSum = getTotalTodayCallsSummary(
      keyCount,
      plainKeys.length > 0 ? plainKeys : undefined,
      paidUnlimited,
      store.geminiModel,
    );

    const totalPct = quotaSum.paidUnlimited
      ? quotaSum.totalCallsToday > 0
        ? 20
        : 0
      : quotaSum.freeCapacity > 0
        ? Math.min(100, Math.round((quotaSum.freeCallsToday / quotaSum.freeCapacity) * 100))
        : 0;

    const activeModels = getActiveGeminiModelList();
    const highTierModels = activeModels.filter((m) => /^gemini-[4-9](?:$|-)/i.test(m.id));
    const selectableModels = highTierModels.length > 0 ? highTierModels : activeModels;
    const cachedBundle = loadCachedFetchedModels();
    const fetchedBadgeText = cachedBundle
      ? `已同步官方列表，已筛选 ${selectableModels.length} 个 Gemini 4 高质量模型（更新于 ${formatFetchedTime(cachedBundle.fetchedAt)}）`
      : `当前仅开放 Gemini 4 高质量系列（共 ${selectableModels.length} 个，已屏蔽低端模型避免降质）`;

    const isKnownModel = selectableModels.some((m) => m.id === store.geminiModel);
    const showCustomModelInput = forceCustomModelInput || !isKnownModel;
    const selectVal = showCustomModelInput ? "__custom__" : store.geminiModel;

    const modelOptions = [
      ...selectableModels.map(
        (m) =>
          `<option value="${esc(m.id)}" ${selectVal === m.id ? "selected" : ""}>${esc(m.label)}</option>`,
      ),
      `<option value="__custom__" ${selectVal === "__custom__" ? "selected" : ""}>手动输入自定义模型 ID...</option>`,
    ].join("");

    const reviewCandidates = selectableModels.filter((m) =>
      /^gemini-[4-9](?:$|-)/i.test(m.id),
    );
    const reviewModelOptions = [
      `<option value="" ${!store.geminiReviewModel ? "selected" : ""}>与主模型一致（严禁降级 · 拥堵重试当前模型并保断点）</option>`,
      ...reviewCandidates.map(
        (m) =>
          `<option value="${esc(m.id)}" ${store.geminiReviewModel === m.id ? "selected" : ""}>疑难句 / 拥堵切换至同级 ${esc(m.displayName || m.id)}</option>`,
      ),
      ...(store.geminiReviewModel &&
      /^gemini-[4-9](?:$|-)/i.test(store.geminiReviewModel) &&
      !reviewCandidates.some((m) => m.id === store.geminiReviewModel)
        ? [
            `<option value="${esc(store.geminiReviewModel)}" selected>疑难句升级至 ${esc(store.geminiReviewModel)}</option>`,
          ]
        : []),
    ].join("");

    const keyRowsHtml =
      keyCount > 0
        ? `<div style="display:flex;flex-direction:column;gap:0.35rem;max-block-size:195px;overflow-y:auto;padding-inline-end:2px">
            ${Array.from({ length: keyCount }, (_, idx) => {
              const rawKey = plainKeys[idx] || "";
              const mk =
                maskedList[idx] ||
                (rawKey ? `${rawKey.slice(0, 6)}...${rawKey.slice(-4)}` : "***");
              const u = usageByIdx[idx];
              const showErr = u.lastStatus !== "ok" && Boolean(u.lastError);
              return `
                <div style="display:flex;flex-direction:column;gap:0.2rem;padding:0.4rem 0.6rem;border:1px solid var(--border-subtle);border-radius:6px;background:var(--bg-subtle)">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:0.45rem;flex-wrap:wrap">
                    <span class="mono-cell">#${idx + 1} · ${esc(mk)}</span>
                    <div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:wrap">
                      ${renderKeyTierButton(idx, rawKey, u)}
                      ${renderKeyHealthBadge(u)}
                      ${renderKeyQuotaBadge(u)}
                      <button type="button" class="seg-option" data-del-key-idx="${idx}">删除</button>
                    </div>
                  </div>
                  ${
                    showErr
                      ? `<div class="field-hint" style="color:var(--status-err-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(u.lastError || "")}">${esc(u.lastError || "")}</div>`
                      : ""
                  }
                </div>`;
            }).join("")}
          </div>`
        : `<div class="field-hint">尚未添加任何 Gemini Key。支持 Google AI Studio <strong>免费 Key (AIza... / AQ....)</strong>、<strong>绑卡付费 Key</strong> 及 <strong>Vertex AI 付费 Key</strong> 混用。</div>`;

    const customKeyRowsHtml =
      customKeyCount > 0
        ? `<div style="display:flex;flex-direction:column;gap:0.3rem;max-block-size:145px;overflow-y:auto;padding-inline-end:2px">
            ${Array.from({ length: customKeyCount }, (_, idx) => {
              const rawK = plainCustomKeys[idx] || "";
              const mk =
                customMaskedList[idx] ||
                (rawK.length > 10 ? `${rawK.slice(0, 5)}...${rawK.slice(-4)}` : "***");
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:0.45rem;padding:0.35rem 0.6rem;border:1px solid var(--border-subtle);border-radius:6px;background:var(--bg-subtle)">
                  <span class="mono-cell">#${idx + 1} · ${esc(mk)}</span>
                  <button type="button" class="seg-option" data-del-custom-key-idx="${idx}">删除</button>
                </div>`;
            }).join("")}
          </div>`
        : `<div class="field-hint">${
            isOpenAiMode
              ? "当前未填密钥（<strong>本机私有部署免密可直接运行</strong>；若您的自定义接口需要鉴权，请在下方粘贴密钥，与 Google Key 独立加密保存互不干扰）。"
              : `当前自定义代理密钥池为空${keyCount > 0 ? `（将自动复用已保存的 ${keyCount} 个 Gemini Key，也可在下方单独配置代理接口专属 Key）` : "，请在下方粘贴代理接口密钥"}。`
          }</div>`;

    const paidOnlySelected = isPaidOnlyGeminiModel(store.geminiModel);
    const nativeMaxOut = resolveNativeMaxOutputTokens(store.geminiModel);
    const maxPoolBadge = nativeMaxOut >= 1024 ? `${Math.round(nativeMaxOut / 1024)}K` : String(nativeMaxOut);
    const supportsXHigh = /^gemini-4-(?:hydrogen|neon)/i.test(store.geminiModel);
    const rateBadgeText = resolveModelFreeRateBadge(store.geminiModel);

    let quotaHeaderText: string;
    if (paidOnlySelected && quotaSum.paidKeyCount === 0) {
      quotaHeaderText = `当前模型 ${store.geminiModel} 为付费专属（免费层 0 次/天）· 当前无已标记的付费 Key，请切换免费可用模型或将已绑卡密钥标为「付费 Key」`;
    } else if (quotaSum.paidKeyCount > 0 && quotaSum.freeKeyCount > 0) {
      quotaHeaderText = `混合密钥池（付费 ${quotaSum.paidKeyCount} 个 + 免费 ${quotaSum.freeKeyCount} 个 · 每批 ${activeBatchSize} 条）· 今日总调用 ${quotaSum.totalCallsToday} 次${paidOnlySelected ? "（当前模型自动仅走付费 Key）" : `（免费池 ${quotaSum.freeCallsToday} / ${quotaSum.freeCapacity} 次，单项目上限 ${activePerKeyQuota} 次/天）`}`;
    } else if (quotaSum.paidUnlimited) {
      quotaHeaderText = `付费密钥模式（${quotaSum.paidKeyCount} 个 · 每批 ${resolveModelOptimalBatchSize(store.geminiModel, true)} 条并发）· 今日已调用 ${quotaSum.totalCallsToday} 次（日期 ${esc(quotaSum.day)} · 不设每日封顶限制）`;
    } else {
      quotaHeaderText = `免费密钥模式（${quotaSum.freeKeyCount} 个 · ${store.geminiModel}：${rateBadgeText} · 自动每批 ${activeBatchSize} 条）· 今日已调用 ${quotaSum.freeCallsToday} / ${quotaSum.freeCapacity} 次`;
    }

    const providerSwitcherHtml = `
      <div class="field-group">
        <span class="field-label">AI 接口模式选择（支持 Google 官方 / 本地部署 / 自定义 API 地址）</span>
        <div class="segmented-group" role="group" aria-label="AI 服务提供方模式" style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));inline-size:100%">
          <button type="button" class="seg-option" data-provider-mode="gemini_official" aria-pressed="${isOfficialMode}">Google 官方 Gemini</button>
          <button type="button" class="seg-option" data-provider-mode="openai_compatible" aria-pressed="${isOpenAiMode}">自定义 OpenAI 兼容接口</button>
          <button type="button" class="seg-option" data-provider-mode="gemini_custom_url" aria-pressed="${isGeminiProxyMode}">自定义 Gemini 代理地址</button>
        </div>
      </div>
    `;

    const fetchedCustomOptsHtml =
      store.fetchedCustomModels.length > 0
        ? `
          <div style="margin-block-start:0.25rem">
            <label class="field-hint" for="sel-fetched-custom-model">已从接口拉取 ${store.fetchedCustomModels.length} 个模型，点击切换：</label>
            <select id="sel-fetched-custom-model" name="fetchedCustomModel" class="select-input" style="margin-block-start:0.15rem">
              <option value="">-- 选择已拉取的模型 --</option>
              ${store.fetchedCustomModels
                .map(
                  (m) =>
                    `<option value="${esc(m.id)}" ${m.id === store.customApiModel ? "selected" : ""}>${esc(m.id)}</option>`,
                )
                .join("")}
            </select>
          </div>`
        : "";

    const customApiSectionHtml = !isOfficialMode
      ? `
        <div class="field-group" style="padding:0.6rem 0.75rem;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-subtle)">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.45rem">
            <span class="field-label">${
              isOpenAiMode
                ? "自定义 OpenAI 兼容接口配置（通过本机后台直连，无浏览器跨域限制，自动兼容 <think> 思考模型）"
                : "自定义 Gemini 反向代理 / 中转接口配置（原生 /v1beta/models/...:generateContent 协议）"
            }</span>
            ${
              isOpenAiMode
                ? `<button type="button" id="btn-fetch-custom-models" class="btn btn-compact" ${isFetchingModels ? "disabled" : ""}>
                    ${icons.cloudSync}
                    <span>${isFetchingModels ? "正在拉取接口模型..." : "拉取接口 /models 列表"}</span>
                  </button>`
                : ""
            }
          </div>

          <div class="${isOpenAiMode ? "col-grid-2" : ""}" style="margin-block-start:0.35rem">
            <div class="field-group">
              <label class="field-label" for="inp-custom-base-url">接口地址（Base URL）</label>
              <input
                id="inp-custom-base-url"
                name="customApiBaseUrl"
                type="url"
                class="text-input mono-input"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                aria-describedby="hint-custom-base-url"
                placeholder="${isOpenAiMode ? "自行输入接口地址，如 http://127.0.0.1:11434/v1" : "自行输入代理根地址，如 https://your-proxy.example.com"}"
                value="${esc(store.customApiBaseUrl)}"
              />
              <span id="hint-custom-base-url" class="field-hint">${
                isOpenAiMode
                  ? "自行填写本地或自定义服务地址（到端口或 /v1 即可，系统自动补全 /v1/chat/completions）。"
                  : "自行填写代理根地址即可，系统自动拼接 /v1beta/models/{模型}:generateContent。"
              }</span>
            </div>

            ${
              isOpenAiMode
                ? `
              <div class="field-group">
                <label class="field-label" for="inp-custom-model-id">模型名称（Model ID）</label>
                <input
                  id="inp-custom-model-id"
                  name="customApiModel"
                  type="text"
                  class="text-input mono-input"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  aria-describedby="hint-custom-model-id"
                  placeholder="自行输入模型 ID，或点击上方拉取列表"
                  value="${esc(store.customApiModel)}"
                />
                <span id="hint-custom-model-id" class="field-hint">填写该接口对应的模型名称，也可填好接口地址后点击右上角「拉取接口 /models 列表」选择。</span>
                ${fetchedCustomOptsHtml}
              </div>`
                : ""
            }
          </div>

          <div class="col-grid-2" style="margin-block-start:0.35rem">
            <div class="field-group">
              <label class="field-label" for="sel-custom-batch-size">单次发送批次大小（每批字幕条数）</label>
              <select id="sel-custom-batch-size" name="customApiBatchSize" class="select-input">
                <option value="0" ${store.customApiBatchSize === 0 ? "selected" : ""}>自动适配（本地默认 20 条/批 · 云端 35 条/批）</option>
                <option value="10" ${store.customApiBatchSize === 10 ? "selected" : ""}>10 条 / 批（小显存 8B~14B 本地模型推荐）</option>
                <option value="20" ${store.customApiBatchSize === 20 ? "selected" : ""}>20 条 / 批（32B 本地模型均衡推荐）</option>
                <option value="35" ${store.customApiBatchSize === 35 ? "selected" : ""}>35 条 / 批（云端大模型推荐）</option>
                <option value="50" ${store.customApiBatchSize === 50 ? "selected" : ""}>50 条 / 批（长上下文旗舰模型）</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="sel-custom-concurrency">最大并发请求线程</label>
              <select id="sel-custom-concurrency" name="customApiConcurrency" class="select-input">
                <option value="0" ${store.customApiConcurrency === 0 ? "selected" : ""}>自动适配（本机单卡默认 1 并发防爆显存 · 云端多并发）</option>
                <option value="1" ${store.customApiConcurrency === 1 ? "selected" : ""}>1 线程串行（本地 Ollama / LM Studio 最稳推荐）</option>
                <option value="2" ${store.customApiConcurrency === 2 ? "selected" : ""}>2 线程并发（本地 vLLM / 双卡推荐）</option>
                <option value="4" ${store.customApiConcurrency === 4 ? "selected" : ""}>4 线程并发（云端 API 推荐）</option>
                <option value="8" ${store.customApiConcurrency === 8 ? "selected" : ""}>8 线程高速并发（高并发付费中转推荐）</option>
              </select>
            </div>
          </div>
        </div>

        <div class="field-group">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.35rem">
            <span class="field-label">自定义接口专属密钥池 (${customKeyCount} 个 · 独立加密保存，不覆盖 Google Key)</span>
            ${
              customKeyCount > 0
                ? `<button type="button" id="btn-clear-custom-keys" class="seg-option">清空自定义密钥</button>`
                : ""
            }
          </div>
          ${customKeyRowsHtml}
          <label class="field-label" for="txt-custom-api-keys" style="margin-block-start:0.35rem">新增自定义接口 API Key（本地免密部署可留空；支持多 Key 轮换）</label>
          <textarea
            id="txt-custom-api-keys"
            name="customApiKeysDraft"
            class="text-area"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            style="min-block-size:54px"
            placeholder="${isOpenAiMode ? "本地 Ollama / vLLM 无需填写，直接点下方『检测自定义接口连接』即可；云端接口粘贴 sk-...（每行一个）" : "粘贴代理站密钥（每行一个；若留空则自动复用已保存的 Gemini Key）"}"
          >${esc(prevCustomDraft)}</textarea>
          <div class="btn-row-compact">
            <button type="button" id="btn-add-custom-keys" class="btn btn-compact">+ 追加到自定义密钥池</button>
            <button type="button" id="btn-test-custom-api" class="btn btn-compact btn-primary">检测自定义接口连接</button>
          </div>
        </div>
      `
      : "";

    const geminiModelSectionHtml = !isOpenAiMode
      ? `
        <div class="field-group" style="padding:0.55rem 0.7rem;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-subtle)">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.5rem">
            <div>
              <span class="field-label">Gemini 模型与深度思考设置（已按 Google 真实免费额度校准）</span>
              <div id="hint-fetched-models" class="field-hint">${esc(fetchedBadgeText)}</div>
            </div>
            ${
              isOfficialMode
                ? `<button
                    type="button"
                    id="btn-fetch-latest-models"
                    class="btn btn-compact"
                    ${isFetchingModels ? "disabled" : ""}
                    title="使用已保存或下方输入框中的 API Key 从 Google 官方接口实时拉取最新可用模型"
                  >
                    ${icons.cloudSync}
                    <span>${isFetchingModels ? "正在拉取最新模型..." : "拉取最新模型列表"}</span>
                  </button>`
                : ""
            }
          </div>

          <div class="col-grid-2" style="margin-block-start:0.45rem">
            <div class="field-group">
              <label class="field-label" for="sel-gemini-model">主 AI 模型（锁定 Gemini 4 高质量系列）</label>
              <select id="sel-gemini-model" name="geminiModel" class="select-input" aria-describedby="hint-model-rate">${modelOptions}</select>
              <span id="hint-model-rate" class="field-hint">当前模型规格：<strong>${esc(rateBadgeText)}</strong> · 每批 ${activeBatchSize} 条 · 输出池 ${esc(maxPoolBadge)} tokens</span>
              ${
                showCustomModelInput
                  ? `<input id="inp-custom-gemini-model" name="customGeminiModel" type="text" class="text-input mono-input" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-block-start:0.25rem" placeholder="输入自定义模型 ID，如 gemini-4-hydrogen" value="${esc(store.geminiModel)}" />`
                  : ""
              }
            </div>

            <div class="field-group">
              <label class="field-label" for="sel-gemini-thinking">深度思考等级（Thinking Level）</label>
              <select id="sel-gemini-thinking" name="geminiThinkingLevel" class="select-input" aria-describedby="hint-gemini-thinking">
                <option value="high" ${store.geminiThinkingLevel === "high" ? "selected" : ""}>HIGH · 高阶深度思考（默认最准推荐 · ${esc(maxPoolBadge)} 共享池）</option>
                <option value="xhigh" ${store.geminiThinkingLevel === "xhigh" ? "selected" : ""}>XHIGH · 超深极限推理（${supportsXHigh ? "当前模型原生支持" : "Hydrogen/Neon 专属，当前自动按 HIGH 执行"}）</option>
                <option value="medium" ${store.geminiThinkingLevel === "medium" ? "selected" : ""}>MEDIUM · 均衡思考（兼顾推理深度与响应速度）</option>
                <option value="low" ${store.geminiThinkingLevel === "low" ? "selected" : ""}>LOW · 轻量快速思考</option>
              </select>
              <span id="hint-gemini-thinking" class="field-hint">不设固定小预算卡脖子，由模型在 ${esc(maxPoolBadge)} 原生上限内动态分配思考 token。</span>
            </div>
          </div>

          <div class="col-grid-2" style="margin-block-start:0.35rem">
            <div class="field-group">
              <label class="field-label" for="sel-gemini-review-model">疑难长句复核 / 同级 Gemini 4 备援（可选 · 不降级）</label>
              <select id="sel-gemini-review-model" name="geminiReviewModel" class="select-input">${reviewModelOptions}</select>
            </div>
            <div class="field-group">
              <label class="field-label" for="sel-gemini-rot">付费 / 免费多密钥调度策略</label>
              <select id="sel-gemini-rot" name="geminiRotation" class="select-input">
                <option value="round_robin" ${store.geminiRotation === "round_robin" ? "selected" : ""}>均衡轮换 + 限流/满额自动秒切（推荐）</option>
                <option value="free_first" ${store.geminiRotation === "free_first" ? "selected" : ""}>免费 Key 优先省费 · 限流/满额自动切付费 Key</option>
                <option value="paid_first" ${store.geminiRotation === "paid_first" ? "selected" : ""}>付费 Key 高速优先 · 故障自动切备用 Key</option>
                <option value="failover" ${store.geminiRotation === "failover" ? "selected" : ""}>顺序主备 + 报错自动秒切</option>
              </select>
            </div>
          </div>
          ${
            isOfficialMode && paidOnlySelected && quotaSum.paidKeyCount === 0 && keyCount > 0
              ? `<div class="notice-bar notice-error" role="status" aria-live="polite" style="border-radius:6px;margin-block-start:0.35rem">
                  所选模型 <strong>${esc(store.geminiModel)}</strong> 在免费层额度为 0（仅支持付费 Key）。可切换为免费可用的 <code>gemini-4-hydrogen</code>（20次/天），或将下方已绑卡密钥点击切换为「💳 付费 Key」。
                </div>`
              : ""
          }
        </div>`
      : "";

    const officialKeysSectionHtml = isOfficialMode
      ? `
        <div class="field-hint" style="padding:0.38rem 0.65rem;border-radius:6px;border:1px solid var(--border-subtle);background:var(--bg-subtle)">
          <strong>Google 免费配额重要规则：</strong>Google 官方免费层 <code>20次/天</code> 是<strong>按 Google Cloud 项目（PerProject）</strong>而非单个 Key 计算！若在同一个项目内创建多个 Key，它们会共享同一个 20 次桶；创建新 Key 时请选择 <code>Create API key in new project</code>（每个独立项目各自拥有 20 次/天）。
        </div>

        <div class="field-group">
          <label class="checkbox-row">
            <input type="checkbox" id="chk-gemini-paid-unlimited" name="geminiPaidUnlimited" ${paidUnlimited ? "checked" : ""} />
            <span>全局默认按「付费不限额」对待未单独标记的密钥（支持 AIza... 与 AQ....）</span>
          </label>
        </div>

        <div class="progress-strip">
          <div class="field-label-row">
            <span class="field-label" style="font-size:var(--text-xs)">
              ${esc(quotaHeaderText)}
            </span>
            <button type="button" id="btn-reset-key-quota" class="seg-option">重置今日统计</button>
          </div>
          <div class="progress-bar-track">
            <div class="progress-bar-fill" style="width:${quotaSum.totalCallsToday > 0 ? Math.max(3, totalPct) : 0}%"></div>
          </div>
        </div>

        <div class="field-group">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.35rem">
            <span class="field-label">已本机加密存储的 Google 密钥池 (${keyCount} 个 · 可逐个点击切换免费/付费)</span>
            <div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:wrap">
              ${
                keyCount > 0
                  ? `
                  <button type="button" id="btn-all-tier-free" class="seg-option" title="将所有密钥统一标记为免费限额保护">全部标为免费</button>
                  <button type="button" id="btn-all-tier-paid" class="seg-option" title="将所有密钥统一标记为已绑卡付费不限额">全部标为付费</button>
                  `
                  : ""
              }
              ${
                invalidCount > 0
                  ? `<button type="button" id="btn-clean-invalid-keys" class="seg-option" style="color:var(--status-err-fg)">清理失效密钥 (${invalidCount} 个)</button>`
                  : ""
              }
              ${
                keyCount > 0
                  ? `<button type="button" id="btn-clear-all-keys" class="seg-option">清空全部</button>`
                  : ""
              }
            </div>
          </div>
          ${keyRowsHtml}
        </div>

        <div class="field-group">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.5rem">
            <label class="field-label" for="txt-gemini-keys">新增 Google API Key（支持一次粘贴多个，每行一个，自动去重）</label>
            <div style="display:flex;align-items:center;gap:0.35rem">
              <label class="field-hint" for="sel-new-key-tier">新增密钥类型：</label>
              <select id="sel-new-key-tier" name="newKeyTier" class="select-input" style="inline-size:auto;padding-block:0.2rem">
                <option value="auto" ${addKeyTierChoice === "auto" ? "selected" : ""}>跟随全局默认（未勾选付费默认免费保护）</option>
                <option value="free" ${addKeyTierChoice === "free" ? "selected" : ""}>🆓 免费 Key (按模型每日限额保护)</option>
                <option value="paid" ${addKeyTierChoice === "paid" ? "selected" : ""}>💳 付费 Key (已绑卡不限额)</option>
              </select>
            </div>
          </div>
          <textarea id="txt-gemini-keys" name="geminiKeysDraft" class="text-area" autocorrect="off" autocapitalize="none" spellcheck="false" style="min-block-size:58px" placeholder="粘贴免费或付费 Google API Key（支持 AIza... 与 AQ....，每行一个或逗号分隔）">${esc(prevDraft)}</textarea>
          <div class="btn-row-compact">
            <button type="button" id="btn-add-gemini-keys" class="btn btn-compact">+ 追加到密钥池</button>
            <button type="button" id="btn-test-gemini" class="btn btn-compact">逐个检测全部密钥${keyCount > 0 ? ` (${keyCount} 个)` : ""}</button>
          </div>
        </div>`
      : "";

    geminiDialog.innerHTML = `
      <div class="dialog-header">
        <h2 id="dlg-gemini-title" class="dialog-title">AI 模型接口配置（Google 官方密钥池 &amp; 本地部署 / 自定义 API）</h2>
        <button type="button" class="seg-option" data-close-gemini aria-label="关闭窗口">${icons.close}</button>
      </div>
      <div class="dialog-body" style="gap:0.65rem">
        ${
          statusMsg
            ? `<div class="notice-bar ${isErr ? "notice-error" : "notice-info"}" role="status" aria-live="polite" style="border-radius:8px">${esc(statusMsg)}</div>`
            : ""
        }
        <div class="field-hint" style="padding:0.4rem 0.65rem;border-radius:6px;background:var(--accent-tint);color:var(--text-primary)">
          已永久启用 <strong>AI 整段剧本语境 + 先意群后断行深度推理 + 硬规则闭环回炉校验</strong>（无可用 AI 接口时不执行断行，确保每一句意思完整）。
        </div>

        ${providerSwitcherHtml}
        ${customApiSectionHtml}
        ${geminiModelSectionHtml}
        ${officialKeysSectionHtml}
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn" data-close-gemini>关闭</button>
        <button type="button" id="btn-save-gemini" class="btn btn-primary" autofocus>保存接口与模型配置</button>
      </div>
    `;

    const resolveActiveModel = (): GeminiModelId => {
      const selEl = geminiDialog.querySelector<HTMLSelectElement>("#sel-gemini-model");
      if (!selEl) return store.geminiModel || DEFAULT_GEMINI_MODEL_ID;
      const selVal = selEl.value ?? DEFAULT_GEMINI_MODEL_ID;
      if (selVal === "__custom__") {
        const customVal =
          geminiDialog
            .querySelector<HTMLInputElement>("#inp-custom-gemini-model")
            ?.value.trim() ?? "";
        return customVal || store.geminiModel || DEFAULT_GEMINI_MODEL_ID;
      }
      return selVal;
    };

    const syncUiPrefs = () => {
      store.geminiEnabled = true;
      const baseInp = geminiDialog.querySelector<HTMLInputElement>("#inp-custom-base-url");
      if (baseInp) store.customApiBaseUrl = baseInp.value.trim();
      const customModInp = geminiDialog.querySelector<HTMLInputElement>("#inp-custom-model-id");
      if (customModInp) store.customApiModel = customModInp.value.trim();
      const batchSzSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-custom-batch-size");
      if (batchSzSel) store.customApiBatchSize = Math.max(0, Number(batchSzSel.value) || 0);
      const concSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-custom-concurrency");
      if (concSel) store.customApiConcurrency = Math.max(0, Number(concSel.value) || 0);

      if (geminiDialog.querySelector("#sel-gemini-model")) {
        store.geminiModel = resolveActiveModel();
      }
      const revSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-gemini-review-model");
      if (revSel) store.geminiReviewModel = revSel.value ?? "";
      const thinkSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-gemini-thinking");
      if (thinkSel) {
        const thinkVal = thinkSel.value;
        store.geminiThinkingLevel =
          thinkVal === "xhigh" || thinkVal === "high" || thinkVal === "medium" || thinkVal === "low"
            ? (thinkVal as GeminiThinkingLevel)
            : DEFAULT_GEMINI_THINKING_LEVEL;
      }
      const paidChk = geminiDialog.querySelector<HTMLInputElement>("#chk-gemini-paid-unlimited");
      if (paidChk) store.geminiPaidUnlimited = paidChk.checked;
      const rotSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-gemini-rot");
      if (rotSel) {
        store.geminiRotation = (rotSel.value as KeyRotationStrategy) ?? "round_robin";
      }
      const tierSel = geminiDialog.querySelector<HTMLSelectElement>("#sel-new-key-tier")?.value;
      if (tierSel === "free" || tierSel === "paid" || tierSel === "auto") {
        addKeyTierChoice = tierSel;
      }
    };

    const flushDraftCustomKeysIfPresent = async (): Promise<number> => {
      const txtEl = geminiDialog.querySelector<HTMLTextAreaElement>("#txt-custom-api-keys");
      const rawNew = txtEl?.value.trim() ?? "";
      if (!rawNew) return 0;
      const incoming = parseCustomApiKeysText(rawNew);
      if (incoming.length === 0) return 0;
      const existing = await hostBridge.getPlainCustomApiKeys().catch(() => []);
      const merged = [...new Set([...existing, ...incoming])];
      const addedCount = merged.length - existing.length;
      store.customApiKeySummary = await hostBridge.saveCustomApiKeys(merged.join("\n"));
      if (txtEl) txtEl.value = "";
      return addedCount;
    };

    geminiDialog.querySelectorAll<HTMLButtonElement>("[data-provider-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        syncUiPrefs();
        const nextMode = btn.dataset.providerMode as AiProviderMode;
        if (
          nextMode === "gemini_official" ||
          nextMode === "openai_compatible" ||
          nextMode === "gemini_custom_url"
        ) {
          store.aiProviderMode = nextMode;
          notifyStateChanged();
          void renderGeminiContent();
        }
      });
    });

    geminiDialog.querySelector("#inp-custom-base-url")?.addEventListener("input", () => {
      syncUiPrefs();
      schedulePersistWorkbenchPrefs();
    });
    geminiDialog.querySelector("#inp-custom-model-id")?.addEventListener("input", () => {
      syncUiPrefs();
      schedulePersistWorkbenchPrefs();
    });
    geminiDialog.querySelector("#sel-custom-batch-size")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
    });
    geminiDialog.querySelector("#sel-custom-concurrency")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
    });
    geminiDialog.querySelector("#sel-fetched-custom-model")?.addEventListener("change", (e) => {
      const val = (e.target as HTMLSelectElement).value.trim();
      if (!val) return;
      syncUiPrefs();
      store.customApiModel = val;
      notifyStateChanged();
      void renderGeminiContent(`已选择接口模型：${val}`);
    });

    geminiDialog.querySelector("#btn-fetch-custom-models")?.addEventListener("click", async () => {
      if (isFetchingModels) return;
      syncUiPrefs();
      await flushDraftCustomKeysIfPresent().catch(() => 0);
      if (!store.customApiBaseUrl.trim()) {
        return renderGeminiContent("请先填写自定义接口地址（Base URL），例如 http://127.0.0.1:11434/v1", true);
      }
      isFetchingModels = true;
      await renderGeminiContent(`正在从 ${store.customApiBaseUrl} 拉取可用模型列表...`);
      try {
        const customKeys = await hostBridge.getPlainCustomApiKeys().catch(() => []);
        const models = await fetchCustomOpenAiModels({
          baseUrl: store.customApiBaseUrl,
          apiKeys: customKeys,
          proxyHttpFn: (p) => hostBridge.proxyCustomHttp(p),
        });
        store.fetchedCustomModels = models;
        if (!store.customApiModel && models.length > 0) {
          store.customApiModel = models[0].id;
        }
        isFetchingModels = false;
        notifyStateChanged();
        await renderGeminiContent(
          `成功从接口拉取 ${models.length} 个模型！当前已选模型：${store.customApiModel}`,
        );
      } catch (err) {
        isFetchingModels = false;
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelector("#btn-add-custom-keys")?.addEventListener("click", async () => {
      syncUiPrefs();
      const txtEl = geminiDialog.querySelector<HTMLTextAreaElement>("#txt-custom-api-keys");
      const rawNew = txtEl?.value.trim() ?? "";
      if (!rawNew) {
        return renderGeminiContent("请先在自定义密钥框中粘贴密钥（本地免密部署无需添加密钥）。", true);
      }
      try {
        const added = await flushDraftCustomKeysIfPresent();
        notifyStateChanged();
        await renderGeminiContent(
          added > 0
            ? `已新增 ${added} 个自定义接口密钥（当前共 ${store.customApiKeySummary.count} 个）。`
            : `该密钥已在自定义密钥池中（共 ${store.customApiKeySummary.count} 个）。`,
        );
      } catch (err) {
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelectorAll<HTMLButtonElement>("[data-del-custom-key-idx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        syncUiPrefs();
        const idx = Number(btn.dataset.delCustomKeyIdx);
        try {
          const existing = await hostBridge.getPlainCustomApiKeys();
          if (idx >= 0 && idx < existing.length) {
            existing.splice(idx, 1);
            store.customApiKeySummary = await hostBridge.saveCustomApiKeys(existing.join("\n"));
            notifyStateChanged();
            await renderGeminiContent(`已删除自定义密钥 #${idx + 1}，当前剩余 ${store.customApiKeySummary.count} 个。`);
          }
        } catch (err) {
          await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
        }
      });
    });

    geminiDialog.querySelector("#btn-clear-custom-keys")?.addEventListener("click", async () => {
      syncUiPrefs();
      try {
        store.customApiKeySummary = await hostBridge.saveCustomApiKeys("");
        notifyStateChanged();
        await renderGeminiContent("已清空自定义接口密钥池（本地免密模式仍可直接使用）。");
      } catch (err) {
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelector("#btn-test-custom-api")?.addEventListener("click", async () => {
      syncUiPrefs();
      try {
        await flushDraftCustomKeysIfPresent();
        notifyStateChanged();
        if (!store.customApiBaseUrl.trim()) {
          return renderGeminiContent("请先填写接口地址（Base URL）再检测连接。", true);
        }
        let customKeys = await hostBridge.getPlainCustomApiKeys().catch(() => []);
        let targetModel =
          store.aiProviderMode === "openai_compatible"
            ? store.customApiModel.trim()
            : store.geminiModel;
        if (!targetModel && store.aiProviderMode === "openai_compatible") {
          await renderGeminiContent(`正在从 ${store.customApiBaseUrl} 自动发现可用模型...`);
          const discovered = await fetchCustomOpenAiModels({
            baseUrl: store.customApiBaseUrl,
            apiKeys: customKeys,
            proxyHttpFn: (p) => hostBridge.proxyCustomHttp(p),
          });
          store.fetchedCustomModels = discovered;
          if (discovered.length > 0) {
            targetModel = discovered[0].id;
            store.customApiModel = targetModel;
            notifyStateChanged();
          }
        }
        if (!targetModel) {
          return renderGeminiContent("请先填写模型名称（Model ID），或先点击「拉取接口 /models 列表」。", true);
        }
        if (store.aiProviderMode === "gemini_custom_url" && customKeys.length === 0) {
          customKeys = await hostBridge.getPlainGeminiKeys().catch(() => []);
          if (customKeys.length === 0) {
            return renderGeminiContent("Gemini 代理模式至少需要 1 个 API Key。", true);
          }
        }
        await renderGeminiContent(
          `正在检测自定义接口 (${store.customApiBaseUrl} · 模型 ${targetModel})...`,
        );
        const client = new GeminiPoolClient({
          providerMode: store.aiProviderMode,
          customBaseUrl: store.customApiBaseUrl,
          customBatchSize: store.customApiBatchSize,
          customConcurrency: store.customApiConcurrency,
          proxyHttpFn: (p) => hostBridge.proxyCustomHttp(p),
          apiKeys: customKeys,
          model: targetModel,
          thinkingLevel: store.geminiThinkingLevel,
          rotation: store.geminiRotation,
        });
        const reports = await client.testAllKeysIndividually();
        const okCount = reports.filter((r) => r.ok).length;
        const first = reports[0];
        await renderGeminiContent(
          okCount > 0
            ? `✓ 自定义接口连接成功！${first?.detail ?? ""}（共检测 ${reports.length} 个通道，可用 ${okCount} 个）`
            : `✗ 自定义接口连接失败：${first?.detail ?? "请检查本地服务是否已启动、Base URL 与模型名是否正确"}`,
          okCount === 0,
        );
      } catch (err) {
        await renderGeminiContent(
          `检测失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    });

    geminiDialog.querySelectorAll("[data-close-gemini]").forEach((b) =>
      b.addEventListener("click", () => geminiDialog.close()),
    );

    geminiDialog.querySelector("#sel-new-key-tier")?.addEventListener("change", () => {
      syncUiPrefs();
    });

    geminiDialog.querySelector("#sel-gemini-model")?.addEventListener("change", (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val === "__custom__") {
        forceCustomModelInput = true;
      } else {
        forceCustomModelInput = false;
        store.geminiModel = val;
      }
      syncUiPrefs();
      notifyStateChanged();
      void renderGeminiContent();
    });

    geminiDialog.querySelector("#sel-gemini-review-model")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
    });

    geminiDialog.querySelector("#sel-gemini-thinking")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
    });

    geminiDialog.querySelector("#sel-gemini-rot")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
    });

    geminiDialog.querySelector("#chk-gemini-paid-unlimited")?.addEventListener("change", () => {
      syncUiPrefs();
      notifyStateChanged();
      void renderGeminiContent();
    });

    const flushDraftKeysToVaultIfPresent = async (): Promise<number> => {
      const txtEl = geminiDialog.querySelector<HTMLTextAreaElement>("#txt-gemini-keys");
      const rawNew = txtEl?.value.trim() ?? "";
      if (!rawNew) return 0;
      const incoming = parseGeminiKeysText(rawNew);
      if (incoming.length === 0) return 0;
      const existing = await hostBridge.getPlainGeminiKeys().catch(() => []);
      if (addKeyTierChoice === "paid" || addKeyTierChoice === "free") {
        setBatchKeyTierPrefs(incoming, addKeyTierChoice);
      }
      const merged = [...new Set([...existing, ...incoming])];
      const addedCount = merged.length - existing.length;
      store.geminiSummary = await hostBridge.saveGeminiKeys(merged.join("\n"));
      if (txtEl) txtEl.value = "";
      return addedCount;
    };

    geminiDialog.querySelector("#btn-fetch-latest-models")?.addEventListener("click", async () => {
      if (isFetchingModels) return;
      syncUiPrefs();
      const draft =
        geminiDialog.querySelector<HTMLTextAreaElement>("#txt-gemini-keys")?.value.trim() ?? "";
      await flushDraftKeysToVaultIfPresent().catch(() => 0);
      isFetchingModels = true;
      await renderGeminiContent("正在连接 Google Gemini 官方接口拉取最新可用模型列表...");
      try {
        const res = await hostBridge.fetchGeminiModels(draft);
        saveCachedFetchedModels(res.models);
        if (!res.models.some((m) => m.id === store.geminiModel) && res.models.length > 0) {
          forceCustomModelInput = false;
        }
        isFetchingModels = false;
        notifyStateChanged();
        await renderGeminiContent(
          `成功拉取 ${res.models.length} 个最新可用 Gemini 模型（来源：${res.source === "vertex" ? "Vertex AI" : "Google AI Studio"} · 密钥 ${res.usedMaskedKey}）！主模型与复核模型下拉框已更新。`,
        );
      } catch (err) {
        isFetchingModels = false;
        await renderGeminiContent(
          err instanceof Error ? err.message : String(err),
          true,
        );
      }
    });

    geminiDialog.querySelectorAll<HTMLButtonElement>("[data-toggle-tier-idx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        syncUiPrefs();
        const idx = Number(btn.dataset.toggleTierIdx);
        const raw = plainKeys[idx];
        if (!raw) return;
        const currentView = getKeyUsageView(raw, store.geminiPaidUnlimited, undefined, store.geminiModel);
        const nextTier: GeminiKeyTier = currentView.effectiveTier === "paid" ? "free" : "paid";
        setKeyTierPref(raw, nextTier);
        notifyStateChanged();
        await renderGeminiContent(
          `已将密钥 #${idx + 1} 切换为「${nextTier === "paid" ? "付费 Key（不限额）" : `免费 Key（${store.geminiModel} 每日 ${resolveModelFreeDailyQuota(store.geminiModel)} 次保护）`}」。`,
        );
      });
    });

    geminiDialog.querySelector("#btn-all-tier-free")?.addEventListener("click", async () => {
      syncUiPrefs();
      setBatchKeyTierPrefs(plainKeys, "free");
      store.geminiPaidUnlimited = false;
      notifyStateChanged();
      await renderGeminiContent("已将所有密钥统一设为「免费 Key」限额保护模式。");
    });

    geminiDialog.querySelector("#btn-all-tier-paid")?.addEventListener("click", async () => {
      syncUiPrefs();
      setBatchKeyTierPrefs(plainKeys, "paid");
      store.geminiPaidUnlimited = true;
      notifyStateChanged();
      await renderGeminiContent("已将所有密钥统一设为「付费 Key（已绑卡不限额）」模式。");
    });

    geminiDialog.querySelector("#btn-reset-key-quota")?.addEventListener("click", () => {
      syncUiPrefs();
      resetTodayKeyUsage();
      notifyStateChanged();
      void renderGeminiContent("已重置今日 AI 密钥调用计数与状态。");
    });

    geminiDialog.querySelector("#btn-clean-invalid-keys")?.addEventListener("click", async () => {
      syncUiPrefs();
      try {
        const existing = await hostBridge.getPlainGeminiKeys();
        const kept = existing.filter((k) => getKeyUsageView(k).lastStatus !== "invalid");
        const removed = existing.length - kept.length;
        store.geminiSummary = await hostBridge.saveGeminiKeys(kept.join("\n"));
        notifyStateChanged();
        await renderGeminiContent(`已清理 ${removed} 个失效密钥，当前剩余 ${store.geminiSummary.count} 个。`);
      } catch (err) {
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelectorAll<HTMLButtonElement>("[data-del-key-idx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        syncUiPrefs();
        const idx = Number(btn.dataset.delKeyIdx);
        try {
          const existing = await hostBridge.getPlainGeminiKeys();
          if (idx >= 0 && idx < existing.length) {
            existing.splice(idx, 1);
            store.geminiSummary = await hostBridge.saveGeminiKeys(existing.join("\n"));
            notifyStateChanged();
            await renderGeminiContent(`已删除第 #${idx + 1} 个密钥，当前剩余 ${store.geminiSummary.count} 个。`);
          }
        } catch (err) {
          await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
        }
      });
    });

    geminiDialog.querySelector("#btn-clear-all-keys")?.addEventListener("click", async () => {
      syncUiPrefs();
      try {
        store.geminiSummary = await hostBridge.saveGeminiKeys("");
        notifyStateChanged();
        await renderGeminiContent("已清空全部 API 密钥。");
      } catch (err) {
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelector("#btn-add-gemini-keys")?.addEventListener("click", async () => {
      syncUiPrefs();
      const txtEl = geminiDialog.querySelector<HTMLTextAreaElement>("#txt-gemini-keys");
      const rawNew = txtEl?.value.trim() ?? "";
      if (!rawNew) return renderGeminiContent("请先在上方输入框粘贴要新增的 API Key。", true);
      try {
        const incoming = parseGeminiKeysText(rawNew);
        if (incoming.length === 0) {
          return renderGeminiContent("未识别到有效的 API Key（长度需不少于 16 位）。", true);
        }
        const addedCount = await flushDraftKeysToVaultIfPresent();
        notifyStateChanged();
        const tierLabel =
          addKeyTierChoice === "paid"
            ? "（已标为付费 Key）"
            : addKeyTierChoice === "free"
              ? "（已标为免费 Key）"
              : "";
        await renderGeminiContent(
          addedCount > 0
            ? `已成功新增 ${addedCount} 个密钥${tierLabel}，当前密钥池共 ${store.geminiSummary.count} 个。`
            : `输入的密钥均已在密钥池中${tierLabel}（共 ${store.geminiSummary.count} 个）。`,
        );
      } catch (err) {
        await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
      }
    });

    geminiDialog.querySelector("#btn-test-gemini")?.addEventListener("click", async () => {
      syncUiPrefs();
      try {
        await flushDraftKeysToVaultIfPresent();
        notifyStateChanged();
        const keys = await hostBridge.getPlainGeminiKeys();
        if (keys.length === 0) {
          return renderGeminiContent("密钥池为空，请先在输入框粘贴至少一个 API Key。", true);
        }
        await renderGeminiContent(
          `正在使用模型 ${store.geminiModel} 逐个检测全部密钥 (0 / ${keys.length})，请稍候...`,
        );
        const client = new GeminiPoolClient({
          apiKeys: keys,
          model: store.geminiModel,
          thinkingLevel: store.geminiThinkingLevel,
          rotation: store.geminiRotation,
          reviewModel: store.geminiReviewModel || undefined,
          paidUnlimited: store.geminiPaidUnlimited,
        });
        const reports = await client.testAllKeysIndividually((rep, done, total) => {
          void renderGeminiContent(
            `正在逐个检测全部密钥 (${done} / ${total})：#${rep.index + 1} ${rep.maskedKey} → ${rep.ok ? rep.detail : rep.detail}`,
            !rep.ok,
          );
        });
        const okCount = reports.filter((r) => r.ok).length;
        const busyCount = reports.filter(
          (r) => !r.ok && (r.status === 503 || r.status === 504 || r.status === 429),
        ).length;
        const invalidCount = reports.length - okCount - busyCount;
        notifyStateChanged();
        const parts = [`可用 ${okCount} 个`];
        if (busyCount > 0) parts.push(`临时拥堵/限流 ${busyCount} 个（密钥本身有效，无需删除）`);
        if (invalidCount > 0) parts.push(`失效 ${invalidCount} 个（可点击「清理失效密钥」移除）`);
        await renderGeminiContent(
          `逐个检测完成（模型 ${store.geminiModel}）：共 ${reports.length} 个密钥 — ${parts.join("，")}`,
          okCount === 0 && busyCount === 0,
        );
      } catch (err) {
        await renderGeminiContent(
          `逐个检测异常：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    });

    geminiDialog
      .querySelector("#btn-save-gemini")
      ?.addEventListener("click", async () => {
        syncUiPrefs();
        forceCustomModelInput = false;
        try {
          await flushDraftKeysToVaultIfPresent();
          await flushDraftCustomKeysIfPresent();
          notifyStateChanged();
          geminiDialog.close();
        } catch (err) {
          await renderGeminiContent(err instanceof Error ? err.message : String(err), true);
        }
      });
  };

  return {
    openOAuthDialog: () => {
      renderOAuthContent();
      oauthDialog.showModal();
    },
    openGeminiDialog: () => {
      const models = getActiveGeminiModelList();
      forceCustomModelInput = !models.some((m) => m.id === store.geminiModel);
      void renderGeminiContent();
      geminiDialog.showModal();
    },
  };
}
