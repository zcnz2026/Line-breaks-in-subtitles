import { sanitizeHttpUrl } from "../google/url-parser";
import { saveBatchQueueCheckpoint } from "../linebreak/checkpoint-store";
import { getActiveLineBreakSpecs, resolveLineBreakSpec } from "../linebreak/presets";
import type { BatchLineBreakItem } from "../linebreak/types";
import { icons } from "./icons";
import {
  bindLiveLogDockEvents,
  renderLiveLogDockHtml,
  renderLiveProgressBannerHtml,
} from "./live-log-dock";
import { getActiveAiModelName, notifyStateChanged, store } from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface LineBreakBatchStageActions {
  onLoadBatchMaster: () => void;
  onConfirmMultiSheets: () => void;
  onRunBatchAll: () => void;
  onRunSingleItem: (itemId: string) => void;
  onPauseRun?: () => void;
  onWriteBatchAll: () => void;
  onWriteSingleItem: (itemId: string) => void;
  onInspectItem: (itemId: string) => void;
  onExportItemXlsx: (itemId: string) => void;
  onOpenGeminiSettings: () => void;
}

export function renderBatchItemStatusCellHtml(item: BatchLineBreakItem): string {
  const statusHtml = (() => {
    switch (item.status) {
      case "pending_confirm_sheet":
        return `<span class="settings-status-pill pill-warn">待选 Sheet (${item.availableTabs.length})</span>`;
      case "queued":
        return `<span class="settings-status-pill pill-muted">待断行预览</span>`;
      case "running": {
        const pct =
          item.totalAiRows > 0
            ? Math.max(4, Math.min(99, Math.round((item.doneAiRows / item.totalAiRows) * 100)))
            : null;
        const valAttr = pct !== null ? ` value="${pct}"` : "";
        const label =
          item.totalAiRows > 0
            ? `断行中 ${item.doneAiRows}/${item.totalAiRows} (${pct}%)`
            : "断行预筛/请求中...";
        return `
          <div style="display:flex;flex-direction:column;gap:0.25rem">
            <span class="settings-status-pill pill-info">${esc(label)}</span>
            <progress class="wb-progress" style="block-size:5px" max="100"${valAttr} aria-label="${esc(item.label)} 断行进度"></progress>
          </div>`;
      }
      case "writing":
        return `
          <div style="display:flex;flex-direction:column;gap:0.25rem">
            <span class="settings-status-pill pill-info">写入云端表格中...</span>
            <progress class="wb-progress" style="block-size:5px" max="100" aria-label="${esc(item.label)} 写入进度"></progress>
          </div>`;
      case "paused_key":
        return `<span class="settings-status-pill pill-warn" title="${esc(item.errorMessage ?? "")}">已存断点 (${item.doneAiRows}/${item.totalAiRows})</span>`;
      case "ready_review":
        return `<span class="settings-status-pill pill-info">预览就绪 · 待确认写入</span>`;
      case "completed": {
        const safeOutUrl = sanitizeHttpUrl(item.outputSheetUrl);
        return safeOutUrl
          ? `<a href="${esc(safeOutUrl)}" target="_blank" rel="noopener noreferrer" class="settings-status-pill pill-ok" style="text-decoration:none" title="点击在浏览器打开新建的工作表">已写入 ${esc(item.outputSheetTitle || "_已断行")} ↗</a>`
          : `<span class="settings-status-pill pill-ok">已写入 ${esc(item.outputSheetTitle || "_已断行")}</span>`;
      }
      case "error":
        return `<span class="settings-status-pill pill-err" title="${esc(item.errorMessage ?? "")}">异常（悬停看原因）</span>`;
    }
  })();

  const errHtml = item.errorMessage
    ? `<div class="batch-err-subtext" title="${esc(item.errorMessage)}">${esc(item.errorMessage)}</div>`
    : "";
  return `${statusHtml}${errHtml}`;
}

export function renderLineBreakBatchStage(
  container: HTMLElement,
  actions: LineBreakBatchStageActions,
): void {
  const prevWrap = container.querySelector<HTMLElement>(".table-wrapper");
  const prevScrollTop = prevWrap?.scrollTop ?? 0;
  const prevScrollLeft = prevWrap?.scrollLeft ?? 0;

  const lb = store.lineBreak;
  const queue = lb.batchQueue;

  const noticeHtml = store.notice
    ? `
      <div class="notice-bar ${store.notice.type === "error" ? "notice-error" : "notice-info"}" role="status">
        <span>${esc(store.notice.message)}</span>
        <button type="button" id="btn-dismiss-batch-notice" class="seg-option">关闭</button>
      </div>`
    : "";

  if (!queue || queue.items.length === 0) {
    const emptyBusy = store.busy
      ? renderLiveProgressBannerHtml({
          labelId: "batch-empty-prog",
          text: store.progressText || "正在读取批量总表...",
          percent: store.progressPercent > 0 ? store.progressPercent : null,
        })
      : "";
    container.innerHTML = `
      <main class="inspector-stage" id="linebreak-inspector">
        ${noticeHtml}
        ${emptyBusy}
        <div class="empty-guide" style="flex:1;overflow-y:auto">
          <h2>多语种总表批量断行（先核对预览 · 确认后再写入）</h2>
          <p>按照您的批量总表格式（<strong>A 列：带语系的表格名称</strong>，<strong>B 列：各语种 Google 表格链接</strong>），支持多语种并发断行：</p>
          <ol>
            <li><strong>第一步（只读预览，不改云端）</strong>：可一键批量跑，也可先点任意语种的「预览核对」进入预览窗口直接点击「开始断行此表」；</li>
            <li><strong>第二步（人工抽查核对 → 确认写入）</strong>：确认无误后可<strong>单表确认写入</strong>或<strong>一键全部写入</strong>各自原始表格新建 <code>{原Sheet名}_已断行</code>（同步回写总表 <code>C/D</code> 列状态）；</li>
            <li>顶部实时显示进度条，底部实时滚动显示 AI 批次与密钥日志；中途遇限额自动保存行级断点。</li>
          </ol>
        </div>
        ${renderLiveLogDockHtml()}
      </main>
    `;
    const nextWrap = container.querySelector<HTMLElement>(".table-wrapper");
    if (nextWrap) {
      nextWrap.scrollTop = prevScrollTop;
      nextWrap.scrollLeft = prevScrollLeft;
    }

    container.querySelector("#btn-dismiss-batch-notice")?.addEventListener("click", () => {
      store.notice = null;
      notifyStateChanged();
    });
    bindLiveLogDockEvents(container);
    return;
  }

  const totalCount = queue.items.length;
  const runningCount = queue.items.filter((i) => i.status === "running" || i.status === "writing").length;
  const readyCount = queue.items.filter((i) => i.status === "ready_review").length;
  const completedCount = queue.items.filter((i) => i.status === "completed").length;
  const pausedCount = queue.items.filter((i) => i.status === "paused_key").length;
  const unconfirmedCount = queue.items.filter((i) => i.needsSheetConfirm).length;
  const totalReviews = queue.items.reduce((s, i) => s + (i.reviewCount || 0), 0);

  const allSpecs = getActiveLineBreakSpecs();
  const langOptCache = new Map<string, string>();
  const renderLangOptions = (selectedCode: string) => {
    const hit = langOptCache.get(selectedCode);
    if (hit !== undefined) return hit;
    const html = allSpecs
      .map(
        (s) =>
          `<option value="${esc(s.code)}" ${s.code === selectedCode ? "selected" : ""}>${esc(s.name)} (${s.mode === "char" ? `${s.singleMax}/${s.doubleMax}` : "尺子"})</option>`,
      )
      .join("");
    langOptCache.set(selectedCode, html);
    return html;
  };

  const rowsHtml = queue.items
    .map((item) => {
      const spec = resolveLineBreakSpec(item.langCode);
      const isItemBusy = item.status === "running" || item.status === "writing";
      const hasMultiTabs = item.availableTabs.length > 1;
      const sheetCellHtml = hasMultiTabs
        ? `
          <div class="batch-inline-cell">
            <select class="select-input select-compact batch-sel-sheet" data-item-id="${esc(item.id)}" ${isItemBusy ? "disabled" : ""}>
              ${item.availableTabs
                .map(
                  (t) =>
                    `<option value="${t.sheetId}" ${t.sheetId === item.selectedSheetId ? "selected" : ""}>${esc(t.title)}</option>`,
                )
                .join("")}
            </select>
            ${
              item.needsSheetConfirm
                ? `<button type="button" class="btn btn-compact batch-btn-confirm-one" data-item-id="${esc(item.id)}" ${isItemBusy ? "disabled" : ""}>确认</button>`
                : ""
            }
          </div>`
        : `<span class="batch-sheet-name">${esc(item.selectedSheetTitle || spec.name)}</span>`;

      const hasRunResult =
        item.status === "ready_review" || item.status === "completed" || Boolean(item.cachedRun);
      const reviewCellHtml = hasRunResult
        ? item.reviewCount > 0
          ? `<span class="batch-review-warn">待核对 ${item.reviewCount} 处</span>`
          : `<span class="field-hint">无待核对项</span>`
        : `<span class="field-hint">—</span>`;

      const canWriteThis = item.status === "ready_review";
      const safeSourceUrl = sanitizeHttpUrl(item.sourceUrl);

      return `
        <tr>
          <th scope="row" class="batch-col-num">${item.masterExcelRow}</th>
          <td>
            <div class="batch-title-row">
              <strong class="batch-doc-title" title="${esc(item.label)}">${esc(item.label)}</strong>
              ${safeSourceUrl ? `<a href="${esc(safeSourceUrl)}" target="_blank" rel="noopener noreferrer" class="batch-ext-link" title="在浏览器打开原始 Google 表格">原表 ↗</a>` : ""}
            </div>
          </td>
          <td>
            <select class="select-input select-compact batch-sel-lang" data-item-id="${esc(item.id)}" ${isItemBusy ? "disabled" : ""}>
              ${renderLangOptions(spec.code)}
            </select>
          </td>
          <td>${sheetCellHtml}</td>
          <td data-batch-status-cell="${esc(item.id)}">
            ${renderBatchItemStatusCellHtml(item)}
          </td>
          <td>${reviewCellHtml}</td>
          <td class="batch-actions-td">
            <div class="batch-actions-row">
              <button
                type="button"
                class="btn btn-compact ${item.status === "ready_review" ? "btn-primary" : ""} batch-btn-preview"
                data-item-id="${esc(item.id)}"
                ${item.status === "writing" ? "disabled" : ""}
                title="打开预览窗口查看原表/实时断行进度，或直接在预览窗口点击『开始断行此表』"
              >${item.status === "running" ? "查看进度/预览" : "预览核对"}</button>
              ${
                canWriteThis
                  ? `<button type="button" class="btn btn-compact btn-connected batch-btn-write-one" data-item-id="${esc(item.id)}" title="立即写入该原始表格新建 _已断行（无需等待其他语种跑完）">确认写入</button>`
                  : ""
              }
              ${
                hasRunResult
                  ? `<button type="button" class="btn btn-compact batch-btn-xlsx" data-item-id="${esc(item.id)}" ${isItemBusy ? "disabled" : ""} title="下载本地 .xlsx 文件">导出.xlsx</button>`
                  : ""
              }
              <button type="button" class="btn btn-compact batch-btn-rerun" data-item-id="${esc(item.id)}" ${isItemBusy ? "disabled" : ""}>
                ${item.status === "paused_key" ? "续跑" : hasRunResult ? "重跑" : "单跑"}
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  const batchActiveBannerHtml =
    lb.batchRunning || runningCount > 0
      ? renderLiveProgressBannerHtml({
          labelId: "batch-stage-live-prog",
          text:
            lb.batchProgressText ||
            `正在执行断行任务（活跃 ${runningCount} 个语种 · 已完成 ${readyCount + completedCount}/${totalCount}）...`,
          percent: lb.batchProgressPercent > 0 ? lb.batchProgressPercent : null,
          subHint: `全量 AI · ${getActiveAiModelName()}`,
          pauseButtonId: "btn-batch-stage-pause",
          pauseLabel: "暂停并存断点",
        })
      : "";

  container.innerHTML = `
    <main class="inspector-stage" id="linebreak-inspector">
      ${noticeHtml}
      ${batchActiveBannerHtml}

      ${
        unconfirmedCount > 0
          ? `<div class="notice-bar notice-info" role="region" aria-label="多工作表确认提示">
              <span>检测到 <strong>${unconfirmedCount}</strong> 个语种表格内含有多个工作表，请先人工确认要断行的 Sheet。</span>
              <button type="button" id="btn-open-multisheet-confirm" class="btn btn-compact btn-primary" ${lb.batchRunning ? "disabled" : ""}>集中确认多工作表 (${unconfirmedCount})</button>
            </div>`
          : ""
      }

      ${
        pausedCount > 0 && !lb.batchRunning
          ? `<div class="notice-bar notice-error" role="region" aria-label="断点接续提示">
              <span>当前有 <strong>${pausedCount}</strong> 个语种保存在中途断点（已完成的行不会重复消耗额度）。补充或更换可用 API Key 后即可无缝接续处理！</span>
              <div style="display:flex;gap:0.4rem;flex-shrink:0">
                <button type="button" id="btn-batch-open-keys" class="btn btn-compact">${icons.key}<span>更换/添加 Key</span></button>
                <button type="button" id="btn-batch-resume-now" class="btn btn-compact btn-primary">${icons.play}<span>继续接续处理</span></button>
              </div>
            </div>`
          : ""
      }

      <div class="batch-queue-header">
        <div class="batch-summary-left">
          <strong class="batch-queue-title">批量总表队列${queue.masterSheetTitle ? ` · ${esc(queue.masterSheetTitle)}` : ""}</strong>
          <span class="col-chip">共 ${totalCount} 个语种</span>
          ${runningCount > 0 ? `<span class="col-chip">运行中 ${runningCount}</span>` : ""}
          ${readyCount > 0 ? `<span class="col-chip">待确认写入 ${readyCount}</span>` : ""}
          <span class="col-chip">已写入 ${completedCount}/${totalCount}</span>
          <span class="col-chip">L列待核对 ${totalReviews} 处</span>
        </div>
        ${
          readyCount > 0
            ? `<button type="button" id="btn-batch-write-all-top" class="btn btn-compact btn-connected" title="立即将已断行完成的语种写入 Google 表格，不影响仍在后台运行的任务">
                ${icons.cloudSync}
                <span>立即写入已就绪表格 (${readyCount})</span>
              </button>`
            : ""
        }
      </div>

      <div tabindex="0" role="region" aria-labelledby="batch-queue-caption" class="table-wrapper">
        <table class="batch-queue-table font-${store.tableFontSize}">
          <caption id="batch-queue-caption">多语种批量断行任务队列</caption>
          <colgroup>
            <col style="inline-size:58px" />
            <col style="inline-size:220px" />
            <col style="inline-size:158px" />
            <col style="inline-size:160px" />
            <col style="inline-size:175px" />
            <col style="inline-size:120px" />
            <col style="inline-size:275px" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" class="batch-col-num">行号</th>
              <th scope="col">A列 表格名称</th>
              <th scope="col">断行语种</th>
              <th scope="col">源工作表</th>
              <th scope="col">当前状态</th>
              <th scope="col">L列核对备注</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
      ${renderLiveLogDockHtml()}
    </main>
  `;

  const nextWrap = container.querySelector<HTMLElement>(".table-wrapper");
  if (nextWrap) {
    nextWrap.scrollTop = prevScrollTop;
    nextWrap.scrollLeft = prevScrollLeft;
  }

  container.querySelector("#btn-dismiss-batch-notice")?.addEventListener("click", () => {
    store.notice = null;
    notifyStateChanged();
  });

  container.querySelector("#btn-open-multisheet-confirm")?.addEventListener("click", () => {
    actions.onConfirmMultiSheets();
  });

  container.querySelector("#btn-batch-open-keys")?.addEventListener("click", () => {
    actions.onOpenGeminiSettings();
  });

  container.querySelector("#btn-batch-resume-now")?.addEventListener("click", () => {
    actions.onRunBatchAll();
  });

  container.querySelector("#btn-batch-write-all-top")?.addEventListener("click", () => {
    actions.onWriteBatchAll();
  });

  container.querySelector("#btn-batch-stage-pause")?.addEventListener("click", () => {
    actions.onPauseRun?.();
  });

  bindLiveLogDockEvents(container);

  const tbody = container.querySelector<HTMLElement>("tbody");
  tbody?.addEventListener("change", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target instanceof HTMLSelectElement && target.classList.contains("batch-sel-lang")) {
      const item = queue.items.find((i) => i.id === target.dataset.itemId);
      if (item) {
        item.langCode = target.value;
        item.langDetected = true;
        void saveBatchQueueCheckpoint(queue);
        notifyStateChanged();
      }
      return;
    }
    if (target instanceof HTMLSelectElement && target.classList.contains("batch-sel-sheet")) {
      const item = queue.items.find((i) => i.id === target.dataset.itemId);
      if (item) {
        const chosenId = Number(target.value);
        item.selectedSheetId = chosenId;
        const tab = item.availableTabs.find((t) => t.sheetId === chosenId);
        if (tab) item.selectedSheetTitle = tab.title;
        item.needsSheetConfirm = false;
        if (item.status === "pending_confirm_sheet") item.status = "queued";
        void saveBatchQueueCheckpoint(queue);
        notifyStateChanged();
      }
    }
  });

  tbody?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-item-id]");
    if (!btn || btn.disabled) return;
    const id = btn.dataset.itemId;
    if (!id) return;
    if (btn.classList.contains("batch-btn-confirm-one")) {
      const item = queue.items.find((i) => i.id === id);
      if (item) {
        item.needsSheetConfirm = false;
        if (item.status === "pending_confirm_sheet") item.status = "queued";
        void saveBatchQueueCheckpoint(queue);
        notifyStateChanged();
      }
      return;
    }
    if (btn.classList.contains("batch-btn-preview")) {
      actions.onInspectItem(id);
      return;
    }
    if (btn.classList.contains("batch-btn-write-one")) {
      actions.onWriteSingleItem(id);
      return;
    }
    if (btn.classList.contains("batch-btn-xlsx")) {
      actions.onExportItemXlsx(id);
      return;
    }
    if (btn.classList.contains("batch-btn-rerun")) {
      actions.onRunSingleItem(id);
    }
  });
}
