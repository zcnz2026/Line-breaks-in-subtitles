import {
  applyAuthoritativeDiskLedger,
  buildTokenUsageCsv,
  computeBucketCost,
  formatCompactTokens,
  formatProviderLabel,
  getTokenUsageLedgerSnapshot,
  getUsageOverviewSummaries,
  type ModelPricingRule,
  replaceTokenUsageLedger,
  resolvePricingForModel,
  subscribeTokenUsageLedger,
  type UsageTotalsSummary,
} from "../ai/token-usage-ledger";
import { hostBridge } from "../platform/bridge";
import { icons } from "./icons";
import { getActiveAiModelName } from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtInt(n: number): string {
  return Math.max(0, Math.trunc(n || 0)).toLocaleString("en-US");
}

function fmtCost(cost: number | null, currency: "$" | "¥"): string {
  if (cost === null || !Number.isFinite(cost)) return "未设单价";
  if (cost === 0) return `${currency}0.00`;
  if (cost < 0.01) return `${currency}${cost.toFixed(5)}`;
  return `${currency}${cost.toFixed(4)}`;
}

function renderSummaryCard(
  title: string,
  subLabel: string,
  sum: UsageTotalsSummary,
  currency: "$" | "¥",
): string {
  const costText = sum.hasAnyPricedBucket ? fmtCost(sum.estimatedCost, currency) : "设单价后自动算费";
  return `
    <div style="display:flex;flex-direction:column;gap:0.25rem;padding:0.6rem 0.75rem;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-subtle)">
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:0.35rem">
        <span class="field-label" style="font-size:var(--text-xs)">${esc(title)}</span>
        <span class="field-hint">${esc(subLabel)}</span>
      </div>
      <div class="mono-input" style="font-size:1.05rem;font-weight:700;color:var(--text-primary)">
        ${fmtInt(sum.calls)} 次 · ${esc(formatCompactTokens(sum.totalTokens))}
      </div>
      <div class="field-hint">
        输入 <strong>${esc(formatCompactTokens(sum.inputTokens))}</strong> · 输出 <strong>${esc(formatCompactTokens(sum.outputTokens))}</strong>${sum.thoughtTokens > 0 ? `（含思考 ${esc(formatCompactTokens(sum.thoughtTokens))}）` : ""}
      </div>
      <div class="field-hint" style="color:${sum.hasAnyPricedBucket ? "var(--accent)" : "var(--text-muted)"};font-weight:${sum.hasAnyPricedBucket ? "600" : "400"}">
        预估费用：${esc(costText)}
      </div>
    </div>
  `;
}

export function mountUsageStatsDialog(root: HTMLElement): {
  openUsageStatsDialog: () => void;
} {
  const dlg = document.createElement("dialog");
  dlg.id = "dlg-usage-stats";
  dlg.className = "dialog-wide";
  dlg.setAttribute("aria-labelledby", "dlg-usage-stats-title");
  dlg.setAttribute("closedby", "any");
  root.append(dlg);

  let viewMode: "by_day_model" | "by_day" = "by_day_model";
  let selectedPricingTarget = "__default__";
  let confirmClearArmed = false;

  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
    confirmClearArmed = false;
  });

  const renderContent = (statusMsg = "", isErr = false) => {
    const ledger = getTokenUsageLedgerSnapshot();
    const overview = getUsageOverviewSummaries(ledger);
    const currency = ledger.currency;

    const knownModels = new Set<string>();
    const activeModel = getActiveAiModelName();
    if (activeModel) knownModels.add(activeModel);
    for (const b of overview.sortedBuckets) {
      if (b.model) knownModels.add(b.model);
    }
    for (const k of Object.keys(ledger.pricingByModel)) {
      if (k && k !== "__default__") knownModels.add(k);
    }

    if (selectedPricingTarget !== "__default__" && !knownModels.has(selectedPricingTarget)) {
      selectedPricingTarget = "__default__";
    }

    const activeRule: ModelPricingRule | undefined = ledger.pricingByModel[selectedPricingTarget];
    const inVal = activeRule !== undefined ? String(activeRule.inputPerMillion) : "";
    const outVal = activeRule !== undefined ? String(activeRule.outputPerMillion) : "";

    const pricingEntries = Object.entries(ledger.pricingByModel);
    const pricingChipsHtml =
      pricingEntries.length > 0
        ? `<div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-block-start:0.35rem">
            ${pricingEntries
              .map(([mKey, r]) => {
                const label = mKey === "__default__" ? "全局默认" : mKey;
                return `<span class="col-chip" style="display:inline-flex;align-items:center;gap:0.35rem">
                  <span>${esc(label)}：入 ${currency}${r.inputPerMillion}/M · 出 ${currency}${r.outputPerMillion}/M</span>
                  <button type="button" class="seg-option" data-del-price-model="${esc(mKey)}" style="padding:0 0.25rem" aria-label="删除 ${esc(label)} 单价">×</button>
                </span>`;
              })
              .join("")}
          </div>`
        : "";

    const storageHint = ledger.storagePath
      ? `持久化落盘文件：${ledger.storagePath}（关闭软件或重启电脑均不会消失）`
      : "已实时持久化存储至本机磁盘（关闭软件不会消失）";

    let tableHtml = "";
    if (overview.sortedBuckets.length === 0) {
      tableHtml = `
        <div class="field-hint" style="padding:1.4rem;text-align:center;border:1px dashed var(--border-subtle);border-radius:8px">
          暂无 Token 消耗记录。开始执行 AI 字幕断行后，每次请求的输入、输出与思考 Token 都会自动实时落盘统计。
        </div>
      `;
    } else if (viewMode === "by_day_model") {
      const rows = overview.sortedBuckets
        .map((b) => {
          const rule = resolvePricingForModel(ledger, b.model);
          const cost = computeBucketCost(b, ledger);
          const ruleHint = rule
            ? `${currency}${rule.inputPerMillion} / ${currency}${rule.outputPerMillion} 每百万`
            : "";
          return `
            <tr>
              <th scope="row" class="mono-cell" style="position:sticky;inset-inline-start:0;background:var(--bg-surface)">${esc(b.date)}</th>
              <td><span class="field-hint">${esc(formatProviderLabel(b.providerMode))}</span></td>
              <td class="mono-cell">${esc(b.model)}</td>
              <td class="mono-cell" style="text-align:end">${fmtInt(b.calls)}</td>
              <td class="mono-cell" style="text-align:end" title="${fmtInt(b.inputTokens)} tokens">${fmtInt(b.inputTokens)}</td>
              <td class="mono-cell" style="text-align:end" title="含思考 Token ${fmtInt(b.thoughtTokens)}">${fmtInt(b.outputTokens)}</td>
              <td class="mono-cell" style="text-align:end;color:var(--text-muted)">${b.thoughtTokens > 0 ? fmtInt(b.thoughtTokens) : "—"}</td>
              <td class="mono-cell" style="text-align:end;font-weight:700">${fmtInt(b.totalTokens)}</td>
              <td class="mono-cell" style="text-align:end;color:${cost !== null ? "var(--accent)" : "var(--text-muted)"}" title="${esc(ruleHint)}">${esc(fmtCost(cost, currency))}</td>
            </tr>
          `;
        })
        .join("");

      tableHtml = `
        <div tabindex="0" role="region" aria-labelledby="usage-stats-table-caption" class="table-wrapper" style="max-block-size:270px;border:1px solid var(--border-subtle);border-radius:8px">
          <table class="spec-table">
            <caption id="usage-stats-table-caption" class="sr-only" style="text-align:start;padding:0.35rem 0.65rem;font-size:var(--text-xs);color:var(--text-muted)">按日期与模型统计的本地 Token 消耗明细表</caption>
            <thead style="position:sticky;inset-block-start:0;z-index:2">
              <tr>
                <th scope="col">日期</th>
                <th scope="col">接口来源</th>
                <th scope="col">模型名称</th>
                <th scope="col" style="text-align:end">次数</th>
                <th scope="col" style="text-align:end">输入 Tokens</th>
                <th scope="col" style="text-align:end">输出计费 Tokens</th>
                <th scope="col" style="text-align:end">其中思考</th>
                <th scope="col" style="text-align:end">合计 Tokens</th>
                <th scope="col" style="text-align:end">预估费用</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    } else {
      const rows = overview.dailyAggregated
        .map(({ date, summary, models }) => {
          return `
            <tr>
              <th scope="row" class="mono-cell" style="position:sticky;inset-inline-start:0;background:var(--bg-surface)">${esc(date)}</th>
              <td><span class="field-hint">${esc(models.join("、"))}</span></td>
              <td class="mono-cell" style="text-align:end">${fmtInt(summary.calls)}</td>
              <td class="mono-cell" style="text-align:end">${fmtInt(summary.inputTokens)}</td>
              <td class="mono-cell" style="text-align:end">${fmtInt(summary.outputTokens)}</td>
              <td class="mono-cell" style="text-align:end;color:var(--text-muted)">${summary.thoughtTokens > 0 ? fmtInt(summary.thoughtTokens) : "—"}</td>
              <td class="mono-cell" style="text-align:end;font-weight:700">${fmtInt(summary.totalTokens)}</td>
              <td class="mono-cell" style="text-align:end;color:${summary.hasAnyPricedBucket ? "var(--accent)" : "var(--text-muted)"}">${esc(summary.hasAnyPricedBucket ? fmtCost(summary.estimatedCost, currency) : "未设单价")}</td>
            </tr>
          `;
        })
        .join("");

      tableHtml = `
        <div tabindex="0" role="region" aria-labelledby="usage-daily-table-caption" class="table-wrapper" style="max-block-size:270px;border:1px solid var(--border-subtle);border-radius:8px">
          <table class="spec-table">
            <caption id="usage-daily-table-caption" style="text-align:start;padding:0.35rem 0.65rem;font-size:var(--text-xs);color:var(--text-muted)">按天汇总的本地 Token 消耗与费用账单</caption>
            <thead style="position:sticky;inset-block-start:0;z-index:2">
              <tr>
                <th scope="col">日期</th>
                <th scope="col">当日使用模型</th>
                <th scope="col" style="text-align:end">总次数</th>
                <th scope="col" style="text-align:end">总输入 Tokens</th>
                <th scope="col" style="text-align:end">总输出计费 Tokens</th>
                <th scope="col" style="text-align:end">其中思考</th>
                <th scope="col" style="text-align:end">当日合计 Tokens</th>
                <th scope="col" style="text-align:end">当日预估费用</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    }

    dlg.innerHTML = `
      <div class="dialog-header">
        <h2 id="dlg-usage-stats-title" class="dialog-title">本地 Token 用量与每日费用统计（持久保存）</h2>
        <button type="button" class="seg-option" data-close-usage aria-label="关闭统计窗口">${icons.close}</button>
      </div>
      <div class="dialog-body" style="gap:0.7rem">
        ${
          statusMsg
            ? `<div class="notice-bar ${isErr ? "notice-error" : "notice-info"}" role="status" aria-live="polite" style="border-radius:8px">${esc(statusMsg)}</div>`
            : ""
        }
        <div class="field-hint" style="padding:0.38rem 0.65rem;border-radius:6px;background:var(--accent-tint);color:var(--text-primary)">
          ${esc(storageHint)}
        </div>

        <div class="col-grid-4">
          ${renderSummaryCard("今日用量", overview.todayKey, overview.today, currency)}
          ${renderSummaryCard("近 7 天累计", "含今日", overview.last7Days, currency)}
          ${renderSummaryCard("近 30 天累计", "月度参考", overview.last30Days, currency)}
          ${renderSummaryCard("历史总累计", `共 ${overview.dailyAggregated.length} 天`, overview.allTime, currency)}
        </div>

        <div class="field-group" style="padding:0.55rem 0.75rem;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-subtle)">
          <div class="field-label-row" style="flex-wrap:wrap;gap:0.45rem">
            <span class="field-label" style="font-size:var(--text-xs)">模型单价核算设置（每 1,000,000 Tokens 单价 · 自动随账单持久保存）</span>
            <div class="segmented-group" role="group" aria-label="计费币种">
              <button type="button" class="seg-option" data-usage-currency="$" aria-pressed="${currency === "$"}">USD ($)</button>
              <button type="button" class="seg-option" data-usage-currency="¥" aria-pressed="${currency === "¥"}">CNY (¥)</button>
            </div>
          </div>
          <div class="col-grid-4" style="margin-block-start:0.25rem">
            <div class="field-group">
              <label class="field-hint" for="sel-price-model">适用模型</label>
              <select id="sel-price-model" name="pricingModelTarget" class="select-input" style="padding-block:0.36rem">
                <option value="__default__" ${selectedPricingTarget === "__default__" ? "selected" : ""}>全局默认单价（通用）</option>
                ${[...knownModels]
                  .map(
                    (m) =>
                      `<option value="${esc(m)}" ${selectedPricingTarget === m ? "selected" : ""}>${esc(m)}</option>`,
                  )
                  .join("")}
              </select>
            </div>
            <div class="field-group">
              <label class="field-hint" for="inp-price-in">输入单价 (${currency} / 百万)</label>
              <input
                id="inp-price-in"
                name="inputPerMillion"
                type="number"
                min="0"
                step="0.0001"
                class="text-input mono-input"
                style="padding-block:0.36rem"
                placeholder="如 0.30（免费填 0）"
                value="${esc(inVal)}"
              />
            </div>
            <div class="field-group">
              <label class="field-hint" for="inp-price-out">输出+思考单价 (${currency} / 百万)</label>
              <input
                id="inp-price-out"
                name="outputPerMillion"
                type="number"
                min="0"
                step="0.0001"
                class="text-input mono-input"
                style="padding-block:0.36rem"
                placeholder="如 2.50（免费填 0）"
                value="${esc(outVal)}"
              />
            </div>
            <div class="field-group">
              <button type="button" id="btn-save-model-price" class="btn btn-compact btn-primary" style="inline-size:100%;padding-block:0.46rem">保存单价并重算</button>
            </div>
          </div>
          <span class="field-hint">注：各大模型接口均将「思考/推理 Token」计入输出单价，表中「输出计费 Tokens」已自动包含思考 Token，无需重复叠加。</span>
          ${pricingChipsHtml}
        </div>

        <div class="field-label-row" style="flex-wrap:wrap;gap:0.45rem">
          <div class="segmented-group" role="group" aria-label="明细统计维度">
            <button type="button" class="seg-option" data-usage-view="by_day_model" aria-pressed="${viewMode === "by_day_model"}">按日期 × 模型明细 (${overview.sortedBuckets.length})</button>
            <button type="button" class="seg-option" data-usage-view="by_day" aria-pressed="${viewMode === "by_day"}">按天汇总账单 (${overview.dailyAggregated.length} 天)</button>
          </div>
          <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap">
            <button type="button" id="btn-export-usage-csv" class="btn btn-compact" ${overview.sortedBuckets.length === 0 ? "disabled" : ""}>
              ${icons.download}
              <span>导出账单 CSV (Excel)</span>
            </button>
            ${
              overview.sortedBuckets.length > 0
                ? confirmClearArmed
                  ? `<button type="button" id="btn-confirm-clear-usage" class="btn btn-compact" style="color:var(--status-err-fg);border-color:var(--status-err-fg)">确认清空全部用量记录</button>
                     <button type="button" id="btn-cancel-clear-usage" class="seg-option">取消</button>`
                  : `<button type="button" id="btn-arm-clear-usage" class="seg-option">清空历史统计</button>`
                : ""
            }
          </div>
        </div>

        ${tableHtml}
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn" data-close-usage autofocus>关闭</button>
      </div>
    `;

    dlg.querySelectorAll("[data-close-usage]").forEach((b) =>
      b.addEventListener("click", () => dlg.close()),
    );

    dlg.querySelectorAll<HTMLButtonElement>("[data-usage-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        viewMode = btn.dataset.usageView === "by_day" ? "by_day" : "by_day_model";
        confirmClearArmed = false;
        renderContent();
      });
    });

    dlg.querySelectorAll<HTMLButtonElement>("[data-usage-currency]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextCur = btn.dataset.usageCurrency === "¥" ? "¥" : "$";
        const curSnap = getTokenUsageLedgerSnapshot();
        const updated = { ...curSnap, currency: nextCur as "$" | "¥" };
        replaceTokenUsageLedger(updated);
        try {
          const disk = await hostBridge.saveTokenUsagePricing({
            currency: nextCur,
            pricingByModel: updated.pricingByModel,
          });
          applyAuthoritativeDiskLedger(disk);
        } catch {
          // keep local mirror
        }
        renderContent();
      });
    });

    dlg.querySelector("#sel-price-model")?.addEventListener("change", (e) => {
      selectedPricingTarget = (e.target as HTMLSelectElement).value || "__default__";
      renderContent();
    });

    dlg.querySelector("#btn-save-model-price")?.addEventListener("click", async () => {
      const rawIn = dlg.querySelector<HTMLInputElement>("#inp-price-in")?.value.trim() ?? "";
      const rawOut = dlg.querySelector<HTMLInputElement>("#inp-price-out")?.value.trim() ?? "";
      const inNum = Number(rawIn);
      const outNum = Number(rawOut);
      if (rawIn === "" || rawOut === "" || !Number.isFinite(inNum) || !Number.isFinite(outNum) || inNum < 0 || outNum < 0) {
        renderContent("请输入大于或等于 0 的输入单价与输出单价（免费或本地模型可填 0）。", true);
        return;
      }
      const curSnap = getTokenUsageLedgerSnapshot();
      const nextPricing = {
        ...curSnap.pricingByModel,
        [selectedPricingTarget]: {
          inputPerMillion: inNum,
          outputPerMillion: outNum,
        },
      };
      replaceTokenUsageLedger({ ...curSnap, pricingByModel: nextPricing });
      try {
        const disk = await hostBridge.saveTokenUsagePricing({
          currency: curSnap.currency,
          pricingByModel: nextPricing,
        });
        applyAuthoritativeDiskLedger(disk);
      } catch {
        // local mirror preserved
      }
      const label = selectedPricingTarget === "__default__" ? "全局默认" : selectedPricingTarget;
      renderContent(`已保存「${label}」单价：输入 ${curSnap.currency}${inNum}/M · 输出 ${curSnap.currency}${outNum}/M`);
    });

    dlg.querySelectorAll<HTMLButtonElement>("[data-del-price-model]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mKey = btn.dataset.delPriceModel || "";
        if (!mKey) return;
        const curSnap = getTokenUsageLedgerSnapshot();
        const nextPricing = { ...curSnap.pricingByModel };
        delete nextPricing[mKey];
        replaceTokenUsageLedger({ ...curSnap, pricingByModel: nextPricing });
        try {
          const disk = await hostBridge.saveTokenUsagePricing({
            currency: curSnap.currency,
            pricingByModel: nextPricing,
          });
          applyAuthoritativeDiskLedger(disk);
        } catch {
          // local mirror preserved
        }
        renderContent();
      });
    });

    dlg.querySelector("#btn-export-usage-csv")?.addEventListener("click", () => {
      const csvText = buildTokenUsageCsv(getTokenUsageLedgerSnapshot());
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `字幕断行_Token用量账单_${overview.todayKey}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    });

    dlg.querySelector("#btn-arm-clear-usage")?.addEventListener("click", () => {
      confirmClearArmed = true;
      renderContent();
    });

    dlg.querySelector("#btn-cancel-clear-usage")?.addEventListener("click", () => {
      confirmClearArmed = false;
      renderContent();
    });

    dlg.querySelector("#btn-confirm-clear-usage")?.addEventListener("click", async () => {
      confirmClearArmed = false;
      const curSnap = getTokenUsageLedgerSnapshot();
      replaceTokenUsageLedger({ ...curSnap, buckets: {} });
      try {
        const disk = await hostBridge.clearTokenUsageLedger();
        replaceTokenUsageLedger(disk);
      } catch {
        // local mirror cleared
      }
      renderContent("已清空全部历史 Token 消耗记录（已保存的模型单价保留不变）。");
    });
  };

  subscribeTokenUsageLedger(() => {
    if (dlg.open) {
      // Avoid clobbering active typing inside price inputs while background batches run
      const activeId = (document.activeElement as HTMLElement | null)?.id;
      if (activeId === "inp-price-in" || activeId === "inp-price-out") return;
      renderContent();
    }
  });

  return {
    openUsageStatsDialog: () => {
      confirmClearArmed = false;
      void hostBridge
        .getTokenUsageLedger()
        .then((disk) => {
          applyAuthoritativeDiskLedger(disk);
          if (dlg.open) renderContent();
        })
        .catch(() => {});
      renderContent();
      dlg.showModal();
    },
  };
}
