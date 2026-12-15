import { getActiveGeminiModelList } from "../ai/gemini-client";
import { getTotalTodayCallsSummary } from "../ai/key-usage-store";
import {
  formatCompactTokens,
  getUsageOverviewSummaries,
} from "../ai/token-usage-ledger";
import { getActiveLineBreakSpecs } from "../linebreak/presets";
import { icons } from "./icons";
import { countEnabledBaselineQaRules } from "./qa-rules-dialog";
import {
  getActiveAiSummaryBadge,
  isActiveAiConfigured,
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

export interface SettingsDialogActions {
  openOAuthDialog: () => void;
  openGeminiDialog: () => void;
  openLineBreakRulesDialog: () => void;
  openQaRulesDialog: () => void;
  openUsageStatsDialog: () => void;
}

export function mountSettingsDialog(
  root: HTMLElement,
  actions: SettingsDialogActions,
): {
  openSettingsDialog: () => void;
} {
  const dlg = document.createElement("dialog");
  dlg.id = "dlg-settings";
  dlg.setAttribute("aria-labelledby", "dlg-settings-title");
  dlg.setAttribute("closedby", "any");
  root.append(dlg);

  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
  });

  const renderContent = () => {
    const oauthConnected = store.auth.authorized;
    const oauthStatusText = oauthConnected
      ? `已授权 ${store.auth.email || "Google 账号"}`
      : store.auth.hasClientJson
        ? "已载入客户端凭据 · 待浏览器登录"
        : "尚未配置 OAuth 凭据（公开链接可直接读，写回 Google 表格需登录授权）";

    const aiReady = isActiveAiConfigured();
    const aiBadge = getActiveAiSummaryBadge();
    const keyCount = store.geminiSummary.count;
    const activeModels = getActiveGeminiModelList();
    const presetFound = activeModels.find((m) => m.id === store.geminiModel);
    const modelLabel = presetFound ? presetFound.label : `${store.geminiModel}（自定义模型）`;
    const reviewSuffix = store.geminiReviewModel
      ? ` · 疑难复核 ${store.geminiReviewModel}`
      : "";
    const quotaSum = getTotalTodayCallsSummary(keyCount, undefined, store.geminiPaidUnlimited, store.geminiModel);
    const quotaLabel = quotaSum.paidUnlimited
      ? `今日已调用 ${quotaSum.totalCallsToday} 次（付费不限额）`
      : `今日已调用 ${quotaSum.totalCallsToday} / ${quotaSum.totalCapacity} 次`;
    const geminiStatusText =
      store.aiProviderMode === "openai_compatible"
        ? aiReady
          ? `当前使用自定义 OpenAI 兼容接口：${store.customApiBaseUrl} · 模型 ${store.customApiModel}${store.customApiKeySummary.count > 0 ? ` · ${store.customApiKeySummary.count} 个密钥` : " · 免密本地模式"}`
          : "已选择自定义 OpenAI 兼容接口，请填写接口地址（Base URL）与模型名称"
        : store.aiProviderMode === "gemini_custom_url"
          ? aiReady
            ? `当前使用自定义 Gemini 代理：${store.customApiBaseUrl} · 模型 ${store.geminiModel}`
            : "已选择自定义 Gemini 代理模式，请填写代理地址与密钥"
          : keyCount > 0
            ? `已配置 ${keyCount} 个 Google 密钥 · ${quotaLabel} · ${modelLabel}${reviewSuffix}`
            : "尚未配置 AI 接口（支持 Google 免费/付费密钥、本地 Ollama/vLLM 及第三方自定义 API）";

    const langSpecsCount = getActiveLineBreakSpecs().length;
    const qaRuleCounts = countEnabledBaselineQaRules(store.qa.options);
    const usageOv = getUsageOverviewSummaries();
    const theme = store.settings.themeMode;

    dlg.innerHTML = `
      <div class="dialog-header">
        <h2 id="dlg-settings-title" class="dialog-title">全局设置与规则配置</h2>
        <button type="button" class="seg-option" data-close-settings aria-label="关闭设置窗口">${icons.close}</button>
      </div>
      <div class="dialog-body">
        <div class="settings-list">
          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                ${icons.key}
                <span>AI 模型与密钥配置（Google 官方 / 本地部署 / 自定义 API）</span>
                <span class="settings-status-pill ${aiReady ? "pill-ok" : "pill-muted"}">
                  ${aiReady ? esc(aiBadge) : "未配置"}
                </span>
              </div>
              <span class="field-hint">${esc(geminiStatusText)}</span>
            </div>
            <button type="button" id="btn-settings-gemini" class="btn btn-primary">
              <span>管理密钥与模型</span>
              ${icons.chevronRight}
            </button>
          </div>

          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                ${icons.shieldCheck}
                <span>Google OAuth 2.0 授权（读写 Google 表格）</span>
                <span class="settings-status-pill ${oauthConnected ? "pill-ok" : store.auth.hasClientJson ? "pill-warn" : "pill-muted"}">
                  ${oauthConnected ? "已连接" : store.auth.hasClientJson ? "待登录" : "未连接"}
                </span>
              </div>
              <span class="field-hint">${esc(oauthStatusText)}</span>
            </div>
            <button type="button" id="btn-settings-oauth" class="btn">
              <span>配置授权</span>
              ${icons.chevronRight}
            </button>
          </div>

          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                ${icons.chartBar}
                <span>本地 Token 用量与每日费用账单（磁盘持久保存）</span>
                <span class="settings-status-pill pill-info">今日 ${usageOv.today.calls} 次 · ${esc(formatCompactTokens(usageOv.today.totalTokens))}</span>
              </div>
              <span class="field-hint">历史累计 ${usageOv.allTime.calls} 次请求（输入 ${esc(formatCompactTokens(usageOv.allTime.inputTokens))} / 输出 ${esc(formatCompactTokens(usageOv.allTime.outputTokens))}），支持设置单价算费与导出 Excel CSV</span>
            </div>
            <button type="button" id="btn-settings-usage-stats" class="btn">
              <span>查看用量账单</span>
              ${icons.chevronRight}
            </button>
          </div>

          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                ${icons.subtitles}
                <span>多语种断行标尺与规则配置库</span>
                <span class="settings-status-pill pill-info">${langSpecsCount} 个语种</span>
              </div>
              <span class="field-hint">支持自定义各语种单行/双行上限、视觉尺子、新增语系及专属补充提示词</span>
            </div>
            <button type="button" id="btn-settings-lb-rules" class="btn">
              <span>管理语种规则</span>
              ${icons.chevronRight}
            </button>
          </div>

          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                ${icons.shieldCheck}
                <span>字幕检查（QA）基础检查项配置</span>
                <span class="settings-status-pill pill-ok">已启 ${qaRuleCounts.enabled}/${qaRuleCounts.total} 项</span>
              </div>
              <span class="field-hint">统一管理硬规则、高亮绿与深红加粗样式、数字/排重/原稿对比及字符型语种正则（默认全开且按语种自动适配）</span>
            </div>
            <button type="button" id="btn-settings-qa-rules" class="btn">
              <span>配置检查项</span>
              ${icons.chevronRight}
            </button>
          </div>

          <div class="settings-item-row">
            <div class="settings-item-meta">
              <div class="settings-item-title">
                <span>界面外观主题</span>
              </div>
              <span class="field-hint">支持浅色、深色或跟随操作系统自动切换</span>
            </div>
            <div class="segmented-group" role="group" aria-label="外观主题">
              <button type="button" class="seg-option" data-theme-opt="system" aria-pressed="${theme === "system"}">跟随系统</button>
              <button type="button" class="seg-option" data-theme-opt="light" aria-pressed="${theme === "light"}">浅色</button>
              <button type="button" class="seg-option" data-theme-opt="dark" aria-pressed="${theme === "dark"}">深色</button>
            </div>
          </div>
        </div>
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn" data-close-settings autofocus>关闭</button>
      </div>
    `;

    dlg.querySelectorAll("[data-close-settings]").forEach((b) =>
      b.addEventListener("click", () => dlg.close()),
    );

    dlg.querySelector("#btn-settings-gemini")?.addEventListener("click", () => {
      dlg.close();
      actions.openGeminiDialog();
    });

    dlg.querySelector("#btn-settings-oauth")?.addEventListener("click", () => {
      dlg.close();
      actions.openOAuthDialog();
    });

    dlg.querySelector("#btn-settings-lb-rules")?.addEventListener("click", () => {
      dlg.close();
      actions.openLineBreakRulesDialog();
    });

    dlg.querySelector("#btn-settings-qa-rules")?.addEventListener("click", () => {
      dlg.close();
      actions.openQaRulesDialog();
    });

    dlg.querySelector("#btn-settings-usage-stats")?.addEventListener("click", () => {
      dlg.close();
      actions.openUsageStatsDialog();
    });

    dlg.querySelectorAll<HTMLButtonElement>("[data-theme-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.themeOpt as "system" | "light" | "dark";
        store.settings.themeMode = next;
        document.documentElement.dataset.theme = next === "system" ? "" : next;
        notifyStateChanged();
        renderContent();
      });
    });
  };

  return {
    openSettingsDialog: () => {
      renderContent();
      dlg.showModal();
    },
  };
}
