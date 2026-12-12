import {
  formatCompactTokens,
  getUsageOverviewSummaries,
} from "../ai/token-usage-ledger";
import { APP_VERSION } from "../platform/version";
import { icons } from "./icons";
import {
  getActiveAiSummaryBadge,
  isActiveAiConfigured,
  type LineBreakWorkMode,
  notifyStateChanged,
  store,
} from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderHeaderBar(
  container: HTMLElement,
  actions: {
    openSettingsDialog: () => void;
    openGeminiDialog: () => void;
    openLineBreakRulesDialog: () => void;
    openUsageStatsDialog: () => void;
  },
): void {
  const oauthConnected = store.auth.authorized;
  const aiReady = isActiveAiConfigured();
  const aiBadge = getActiveAiSummaryBadge();
  const mode = store.lineBreak.mode;
  const usageOv = getUsageOverviewSummaries();
  const todayCalls = usageOv.today.calls;
  const todayTok = usageOv.today.totalTokens;
  const usageBtnText =
    todayCalls > 0
      ? `今日 ${todayCalls}次 · ${formatCompactTokens(todayTok)}`
      : "用量统计";

  const oauthDotClass = oauthConnected
    ? "status-dot-ok"
    : store.auth.hasClientJson
      ? "status-dot-warn"
      : "status-dot-muted";
  const keyDotClass = aiReady ? "status-dot-ok" : "status-dot-muted";

  const settingsTooltip = [
    oauthConnected
      ? `Google 已授权 (${store.auth.email || "已连接"})`
      : "Google OAuth 未授权",
    aiReady ? `AI 引擎就绪 (${aiBadge})` : "AI 接口/密钥未配置",
    "点击打开全局设置与规则库",
  ].join(" · ");

  container.innerHTML = `
    <header class="topbar">
      <div class="brand-group">
        <img src="/app-icon.svg" alt="" class="brand-logo" width="24" height="24" />
        <h1 class="brand-title">字幕断行工作台</h1>
        <span class="settings-status-pill pill-muted">v${esc(APP_VERSION)}</span>
      </div>

      <div
        class="tablist-scroller main-tablist"
        role="tablist"
        aria-label="字幕断行工作模式"
      >
        <button
          type="button"
          role="tab"
          id="tab-mode-single"
          class="tab-btn main-tab-btn"
          data-lb-top-mode="single"
          aria-selected="${mode === "single"}"
          tabindex="${mode === "single" ? "0" : "-1"}"
        >
          ${icons.subtitles}
          <span>单表精修</span>
        </button>
        <button
          type="button"
          role="tab"
          id="tab-mode-batch"
          class="tab-btn main-tab-btn"
          data-lb-top-mode="batch"
          aria-selected="${mode === "batch"}"
          tabindex="${mode === "batch" ? "0" : "-1"}"
        >
          ${icons.tableGrid}
          <span>总表批量</span>
        </button>
      </div>

      <div class="topbar-actions" style="display:flex;align-items:center;gap:0.45rem">
        <button
          type="button"
          id="btn-top-gemini"
          class="btn btn-compact"
          title="配置 Google Gemini 密钥池、本地部署（Ollama/vLLM）或第三方自定义 API 接口"
        >
          ${icons.key}
          <span>${esc(aiBadge)}</span>
        </button>
        <button
          type="button"
          id="btn-top-usage-stats"
          class="btn btn-compact"
          title="查看本地持久保存的每日调用次数、输入/输出/思考 Token 明细与费用核算（关闭软件不丢失）"
        >
          ${icons.chartBar}
          <span>${esc(usageBtnText)}</span>
        </button>
        <button
          type="button"
          id="btn-top-rules"
          class="btn btn-compact"
          title="查看或自定义 38+ 语种标尺、字符阈值与补充断行规则"
        >
          <span>语种与规则</span>
        </button>
        <button
          type="button"
          id="btn-open-settings"
          class="btn btn-settings-trigger"
          title="${esc(settingsTooltip)}"
        >
          ${icons.settings}
          <span>设置</span>
          <span class="settings-dots" aria-hidden="true">
            <span class="status-dot ${oauthDotClass}"></span>
            <span class="status-dot ${keyDotClass}"></span>
          </span>
        </button>
      </div>
    </header>
  `;

  container.querySelector("#btn-top-gemini")?.addEventListener("click", actions.openGeminiDialog);
  container
    .querySelector("#btn-top-usage-stats")
    ?.addEventListener("click", actions.openUsageStatsDialog);
  container
    .querySelector("#btn-top-rules")
    ?.addEventListener("click", actions.openLineBreakRulesDialog);
  container
    .querySelector("#btn-open-settings")
    ?.addEventListener("click", actions.openSettingsDialog);

  const tabBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>("[data-lb-top-mode]"),
  );
  const switchMode = (nextMode: LineBreakWorkMode) => {
    if (store.busy) return;
    if (store.lineBreak.mode === nextMode) return;
    store.lineBreak.mode = nextMode;
    store.lineBreak.batchInspectingItemId = null;
    store.notice = null;
    notifyStateChanged();
  };

  tabBtns.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      switchMode(btn.dataset.lbTopMode as LineBreakWorkMode);
    });
    btn.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabBtns.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabBtns.length) % tabBtns.length;
      if (nextIdx >= 0) {
        e.preventDefault();
        switchMode(tabBtns[nextIdx].dataset.lbTopMode as LineBreakWorkMode);
        tabBtns[nextIdx]?.focus();
      }
    });
  });
}
