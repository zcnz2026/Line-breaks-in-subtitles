import { sanitizeHttpUrl } from "../google/url-parser";
import { getActiveLineBreakSpecs, resolveLineBreakSpec } from "../linebreak/presets";
import { isGreenFillRgb } from "../linebreak/tokenizer";
import type { ImportedSubtitleSheet } from "../linebreak/types";
import { colIndexToLetters } from "../linebreak/xlsx-writer";
import { buildQaAppliedPlan } from "../qa/fix-plan";
import { assessSubtitleLineBreakReadiness, isLikelyLineBrokenTabTitle } from "../qa/readiness";
import type { QaIssue, QaModuleId, QaRunReport } from "../qa/types";
import { icons } from "./icons";
import {
  bindLiveLogDockEvents,
  renderLiveLogDockHtml,
  renderLiveProgressBannerHtml,
} from "./live-log-dock";
import { getActiveQaSheet } from "./qa-runner-controller";
import {
  getActiveAiModelName,
  notifyStateChanged,
  type QaIssueFilter,
  type QaViewMode,
  schedulePersistWorkbenchPrefs,
  store,
  type TableFontSize,
} from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeHex6(hex: string | null | undefined): string | null {
  const s = String(hex || "").trim().toUpperCase();
  return /^[0-9A-F]{6}$/.test(s) ? s : null;
}

function renderTextWithHighlightedAt(text: string): string {
  return esc(text).replace(/@/g, '<span class="lb-at-mark">@</span>');
}

const MODULE_LABELS: Record<QaModuleId, string> = {
  format: "硬规则",
  style: "底色/字体",
  integrity: "完整性",
  regex: "标点正则",
  assist: "辅助列",
  ai: "AI 终审",
};

export interface QaStageActions {
  onRunQa: () => void;
  onPauseQa: () => void;
  onSyncGoogleSheet: () => void;
  onExportXlsx: () => void;
  onOpenQaRulesDialog: () => void;
  onToggleIssueFix: (issueId: string) => void;
  onAcceptAllSafeFixes: () => void;
  onRejectAllFixes: () => void;
  onRunSingleBatchItem: (itemId: string) => void;
  onWriteSingleBatchItem: (itemId: string) => void;
  onInspectBatchItem: (itemId: string) => void;
  onSwitchBatchItemSheet: (itemId: string, sheetId: number) => void;
  onSwitchSingleSheet: (sheetName: string) => void;
  onChangeBatchItemLang: (itemId: string, langCode: string) => void;
  onChangeBatchItemTargetCol: (itemId: string, targetCol: number) => void;
}

export function isQaIssueFixed(iss: QaIssue): boolean {
  return Boolean(iss.acceptedFix && iss.fixKind);
}

export function qaIssueMatchesFilter(iss: QaIssue, filter: QaIssueFilter, query: string): boolean {
  if (filter === "problems" && isQaIssueFixed(iss)) return false;
  if (filter === "error" && (iss.severity !== "error" || isQaIssueFixed(iss))) return false;
  if (filter === "warn" && (iss.severity !== "warn" || isQaIssueFixed(iss))) return false;
  if (filter === "info" && (iss.severity !== "info" || isQaIssueFixed(iss))) return false;
  if (filter === "fixed" && !isQaIssueFixed(iss)) return false;
  if (filter === "fixable" && !iss.fixKind) return false;
  if (
    (filter === "format" ||
      filter === "style" ||
      filter === "integrity" ||
      filter === "regex" ||
      filter === "assist" ||
      filter === "ai") &&
    iss.module !== filter
  ) {
    return false;
  }
  if (query) {
    const q = query.toLowerCase();
    const hay = `${iss.excelRowNumber} ${iss.smartLineId} ${iss.title} ${iss.detail} ${iss.originalText ?? ""} ${iss.suggestedText ?? ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function renderNoticeHtml(): string {
  if (!store.notice) return "";
  return `
    <div class="notice-bar ${store.notice.type === "error" ? "notice-error" : "notice-info"}" role="status">
      <span>${esc(store.notice.message)}</span>
      <button type="button" id="btn-dismiss-qa-notice" class="seg-option">关闭</button>
    </div>`;
}

function renderBusyBannerHtml(): string {
  if (!store.busy) return "";
  const kind = store.qa.busyKind;
  if (kind === "loading") {
    return renderLiveProgressBannerHtml({
      labelId: "qa-stage-prog-lbl",
      text: store.progressText || "正在加载表格数据...",
      percent: store.progressPercent > 0 ? store.progressPercent : null,
      subHint: "表格数据加载中（尚未开始检查）",
    });
  }
  if (kind === "writing") {
    return renderLiveProgressBannerHtml({
      labelId: "qa-stage-prog-lbl",
      text: store.progressText || "正在写回 Google 副本子表...",
      percent: store.progressPercent > 0 ? store.progressPercent : null,
      subHint: "云端副本写入中（不修改原表）",
    });
  }
  return renderLiveProgressBannerHtml({
    labelId: "qa-stage-prog-lbl",
    text: store.progressText || "正在执行字幕检查...",
    percent: store.progressPercent > 0 ? store.progressPercent : null,
    subHint:
      store.qa.options.runAiPart1LineBreak || store.qa.options.runAiPart2Translation
        ? `含 AI 终审 · ${getActiveAiModelName()}`
        : "规则引擎检查中",
    pauseButtonId: "btn-qa-stage-pause",
    pauseLabel: "停止检查",
  });
}

function renderBatchQueueStage(container: HTMLElement, actions: QaStageActions): void {
  const qa = store.qa;
  const items = qa.batchItems;

  if (items.length === 0) {
    container.innerHTML = `
      <main class="inspector-stage" id="qa-inspector">
        ${renderNoticeHtml()}
        ${renderBusyBannerHtml()}
        <div class="empty-guide" style="flex:1;overflow-y:auto">
          <h2>批量检查队列（先预览确认 · 再执行检查）</h2>
          <p>在左侧粘贴批量检查总表 Google 表格链接或导入本地 <code>.xlsx</code>：<strong>A 列放稿件名称</strong>，<strong>B 列放原底稿（可选）</strong>，<strong>C 列放断行后字幕稿</strong>（也支持只放断行稿，或兼容供稿总表）。</p>
          <ol>
            <li>导入后，可在队列中先点任意稿件的<strong>「预览」</strong>查看工作表、目标字幕列与内容是否正确（多子表可直接在预览页切换）；</li>
            <li>确认无误后，可在预览页直接点<strong>「开始检查此表」</strong>，或返回列表一键执行全部<strong>「开始批量检查」</strong>；</li>
            <li>检查完成后按需勾选一键修复，再生成 <code>_已检查</code> 副本子表（绝不改原表）。</li>
          </ol>
        </div>
        ${renderLiveLogDockHtml()}
      </main>
    `;
    bindCommonStageControls(container, actions);
    return;
  }

  const checkedCnt = items.filter((i) => i.status === "checked" || i.status === "written").length;
  const writtenCnt = items.filter((i) => i.status === "written").length;
  const allSpecs = getActiveLineBreakSpecs();
  const renderLangOptions = (selectedCode: string) =>
    allSpecs
      .map(
        (s) =>
          `<option value="${esc(s.code)}" ${s.code === selectedCode ? "selected" : ""}>${esc(s.name)} (${esc(s.code)})</option>`,
      )
      .join("");

  container.innerHTML = `
    <main class="inspector-stage" id="qa-inspector">
      ${renderNoticeHtml()}
      ${renderBusyBannerHtml()}
      <div class="batch-queue-header">
        <div class="batch-summary-left">
          <span class="batch-queue-title">${esc(qa.batchTitle || "批量检查队列")}</span>
          <span class="settings-status-pill pill-muted">共 ${items.length} 份</span>
          <span class="settings-status-pill pill-info">已检 ${checkedCnt}</span>
          <span class="settings-status-pill pill-ok">已写回 ${writtenCnt}</span>
        </div>
      </div>
      <div class="table-wrapper" style="flex:1">
        <table class="batch-queue-table">
          <thead>
            <tr>
              <th style="width:48px">行号</th>
              <th style="width:220px">稿件名称</th>
              <th style="width:170px">工作表 (Sheet)</th>
              <th style="width:136px">语种</th>
              <th style="width:102px">原底稿配对</th>
              <th style="width:116px">状态</th>
              <th style="width:114px">问题统计</th>
              <th style="width:236px">操作</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map((item) => {
                const stPill =
                  item.status === "written"
                    ? `<span class="settings-status-pill pill-ok">已写回 _已检查</span>`
                    : item.status === "checked"
                      ? `<span class="settings-status-pill pill-info">检查完成</span>`
                      : item.status === "running"
                        ? `<span class="settings-status-pill pill-warn">检查中...</span>`
                        : item.status === "writing"
                          ? `<span class="settings-status-pill pill-warn">写回中...</span>`
                          : item.status === "skipped_unbroken"
                            ? `<span class="settings-status-pill pill-warn" title="检测到 0 处或极少 @ 断行且大量长句超限，已防误检拦截">未断行(已跳过)</span>`
                            : item.status === "error"
                              ? `<span class="settings-status-pill pill-err">失败</span>`
                              : `<span class="settings-status-pill pill-muted">待检查</span>`;
                const safeSubUrl = sanitizeHttpUrl(item.subtitleUrl);
                const tabs = item.availableTabs ?? [];
                const sheetCellHtml =
                  tabs.length > 1
                    ? `<select class="select-input select-compact" data-qa-batch-sheet="${esc(item.id)}" ${store.busy ? "disabled" : ""} title="切换待检查的工作表（已自动优先匹配 _已断行 / 成品）">
                        ${tabs
                          .map((t) => {
                            const tag = isLikelyLineBrokenTabTitle(t.title) ? " [已断行]" : "";
                            return `<option value="${t.sheetId}" ${t.sheetId === item.selectedSheetId ? "selected" : ""}>${esc(t.title + tag)}</option>`;
                          })
                          .join("")}
                      </select>`
                    : `<span class="field-hint">${esc(item.selectedSheetTitle || "默认工作表")}</span>`;
                const loadedMeta = item.workbookSheet
                  ? item.readiness?.isLikelyUnbroken
                    ? `<div class="batch-err-subtext">⚠️ ${esc(item.readiness.summary)}</div>`
                    : `<div class="field-hint" style="margin-block-start:2px">已载入：${item.workbookSheet.rows.length} 行 · ${item.readiness?.atRowCount ?? 0} 处 @ · ${colIndexToLetters(item.workbookSheet.columnMap.targetCol)} 列</div>`
                  : "";
                return `
                  <tr>
                    <td class="batch-col-num">${item.masterExcelRow}</td>
                    <td>
                      <div class="batch-title-row">
                        <div class="batch-doc-title" title="${esc(item.label)}">${esc(item.label)}</div>
                        ${safeSubUrl ? `<a href="${esc(safeSubUrl)}" target="_blank" rel="noopener noreferrer" class="batch-ext-link" title="在浏览器打开断行稿 Google 表格">原表 ↗</a>` : ""}
                      </div>
                      ${loadedMeta}
                      ${item.errorMessage && !item.readiness?.isLikelyUnbroken ? `<div class="batch-err-subtext">${esc(item.errorMessage)}</div>` : ""}
                    </td>
                    <td>${sheetCellHtml}</td>
                    <td>
                      <select class="select-input select-compact" data-qa-batch-lang="${esc(item.id)}" ${store.busy ? "disabled" : ""}>
                        ${renderLangOptions(item.langCode)}
                      </select>
                    </td>
                    <td>${item.originalUrl ? `<span class="settings-status-pill pill-ok">已配对原底稿</span>` : `<span class="settings-status-pill pill-muted">无原底稿</span>`}</td>
                    <td>${stPill}</td>
                    <td>
                      ${
                        item.report
                          ? `<span class="qa-count-err">错 ${item.errorCount}</span> · <span class="qa-count-warn">警 ${item.warnCount}</span>`
                          : "—"
                      }
                    </td>
                    <td class="batch-actions-td">
                      <div class="batch-actions-row">
                        <button type="button" class="btn btn-compact" data-qa-batch-inspect="${esc(item.id)}" ${store.busy ? "disabled" : ""} title="${item.report ? "查看检查结果与修复项" : "先载入并预览原表格内容、核对工作表与字幕列"}">${item.report ? "预览结果" : "预览"}</button>
                        <button type="button" class="btn btn-compact" data-qa-batch-run="${esc(item.id)}" ${store.busy ? "disabled" : ""}>${item.report ? "重检" : "检查"}</button>
                        <button type="button" class="btn btn-compact" data-qa-batch-write="${esc(item.id)}" ${store.busy || !item.report ? "disabled" : ""}>写回副本</button>
                        ${(() => {
                          const safeOut = sanitizeHttpUrl(item.outputSheetUrl);
                          return safeOut
                            ? `<a href="${esc(safeOut)}" target="_blank" rel="noopener noreferrer" class="batch-ext-link">打开 ↗</a>`
                            : "";
                        })()}
                      </div>
                    </td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
      ${renderLiveLogDockHtml()}
    </main>
  `;

  bindCommonStageControls(container, actions);
  container.querySelectorAll<HTMLButtonElement>("[data-qa-batch-run]").forEach((btn) => {
    btn.addEventListener("click", () => actions.onRunSingleBatchItem(btn.dataset.qaBatchRun!));
  });
  container.querySelectorAll<HTMLButtonElement>("[data-qa-batch-inspect]").forEach((btn) => {
    btn.addEventListener("click", () => actions.onInspectBatchItem(btn.dataset.qaBatchInspect!));
  });
  container.querySelectorAll<HTMLButtonElement>("[data-qa-batch-write]").forEach((btn) => {
    btn.addEventListener("click", () => actions.onWriteSingleBatchItem(btn.dataset.qaBatchWrite!));
  });
  container.querySelectorAll<HTMLSelectElement>("[data-qa-batch-lang]").forEach((sel) => {
    sel.addEventListener("change", () => {
      if (sel.dataset.qaBatchLang) {
        actions.onChangeBatchItemLang(sel.dataset.qaBatchLang, sel.value);
      }
    });
  });
  container.querySelectorAll<HTMLSelectElement>("[data-qa-batch-sheet]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const id = sel.dataset.qaBatchSheet;
      const sid = parseInt(sel.value, 10);
      if (id && !Number.isNaN(sid)) {
        actions.onSwitchBatchItemSheet(id, sid);
      }
    });
  });
}

function bindCommonStageControls(container: HTMLElement, actions: QaStageActions): void {
  container.querySelector("#btn-dismiss-qa-notice")?.addEventListener("click", () => {
    store.notice = null;
    notifyStateChanged();
  });
  container.querySelector("#btn-qa-stage-pause")?.addEventListener("click", actions.onPauseQa);
  bindLiveLogDockEvents(container);
}

/**
 * Selects the concise, readable preview columns for a subtitle sheet (matching Google Sheets layout),
 * avoiding empty spacer / helper formula clutter while always showing Line, Role, CN, EN, Target, Filter.
 */
function buildPreviewColumnPlan(
  sheet: ImportedSubtitleSheet,
  report: QaRunReport | null,
): Array<
  | { kind: "orig"; srcCol: number; label: string; widthPx: number; isTarget: boolean; isLine: boolean }
  | { kind: "pinyin"; label: string; widthPx: number }
  | { kind: "len"; label: string; widthPx: number }
  | { kind: "qa_status"; label: string; widthPx: number }
  | { kind: "qa_note"; label: string; widthPx: number }
> {
  const cm = sheet.columnMap;
  const mainHeader = sheet.headerRows[sheet.headerRows.length - 1] ?? [];
  const hasPinyin = Boolean(report && Object.keys(report.assist.pinyinByRow).length > 0);
  const cols: ReturnType<typeof buildPreviewColumnPlan> = [];

  const pushOrig = (srcCol: number, fallback: string, widthPx: number, isLine = false, isTarget = false) => {
    if (srcCol < 0) return;
    if (cols.some((c) => c.kind === "orig" && c.srcCol === srcCol)) return;
    const h = (mainHeader[srcCol] ?? "").trim() || fallback;
    cols.push({
      kind: "orig",
      srcCol,
      label: `${colIndexToLetters(srcCol)} · ${h}`,
      widthPx,
      isTarget,
      isLine,
    });
  };

  pushOrig(cm.lineCol, "Line", 64, true, false);
  pushOrig(cm.characterCol, "Character", 110);
  pushOrig(cm.chineseCol, "Chinese", 210);
  pushOrig(cm.englishCol, "English", 230);
  if (hasPinyin) {
    cols.push({ kind: "pinyin", label: "拼音 / 转写", widthPx: 220 });
  }
  pushOrig(cm.targetCol, "Target Language", 310, false, true);
  cols.push({ kind: "len", label: "字数 / @", widthPx: 88 });
  if (cm.filterCol !== undefined && cm.filterCol >= 0) {
    pushOrig(cm.filterCol, "筛选列", 150);
  }
  if (report) {
    cols.push({ kind: "qa_status", label: "检查状态", widthPx: 112 });
    cols.push({ kind: "qa_note", label: "检查备注与建议（勾选即修复）", widthPx: 330 });
  }
  return cols;
}

function renderSpreadsheetPreviewHtml(
  sheet: ImportedSubtitleSheet,
  report: QaRunReport | null,
  filter: QaIssueFilter,
  query: string,
  specSingleMax: number,
  specDoubleMax: number,
): string {
  const plan = report ? buildQaAppliedPlan(sheet, report) : null;
  const cols = buildPreviewColumnPlan(sheet, report);
  const qLower = query.trim().toLowerCase();
  const wrapCls = store.tableWrapMode === "nowrap" ? "table-nowrap" : "table-wrap";
  const fontCls = `font-${store.tableFontSize}`;
  const totalPx = 46 + cols.reduce((s, c) => s + c.widthPx, 0);

  const rowTrs: string[] = [];

  for (let i = 0; i < sheet.rows.length; i += 1) {
    const row = sheet.rows[i];
    const patch = plan?.patchesByRow.get(i);
    const rowIssues = patch?.issues ?? [];

    // Apply row-level filter when report is available
    if (report && filter !== "all") {
      if (!rowIssues.some((iss) => qaIssueMatchesFilter(iss, filter, ""))) continue;
    }

    // Apply search query across visible cells & QA notes
    if (qLower) {
      const textBlob = [
        String(row.excelRowNumber),
        row.rawCells[sheet.columnMap.lineCol] ?? "",
        row.rawCells[sheet.columnMap.characterCol] ?? "",
        row.rawCells[sheet.columnMap.chineseCol] ?? "",
        row.rawCells[sheet.columnMap.englishCol] ?? "",
        row.rawCells[sheet.columnMap.targetCol] ?? "",
        patch?.noteSingleLine ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!textBlob.includes(qLower)) continue;
    }

    const rowSevCls =
      patch && patch.highestSeverity !== "ok"
        ? `qa-sheet-row-${patch.highestSeverity}`
        : "";
    const delCls = patch?.deleteRow ? "qa-sheet-row-deleted" : "";

    const tds = cols.map((col, visIdx) => {
      const stickyCls = visIdx === 0 ? "gs-sticky-col" : "";

      if (col.kind === "orig") {
        const rawVal = row.rawCells[col.srcCol] ?? "";
        let fillRgb = row.cellFillRgb[col.srcCol] ?? null;
        let fontRgb = row.cellFontRgb[col.srcCol] ?? null;
        let bold = Boolean(row.cellBold[col.srcCol]);

        // Reflect accepted style fixes in live preview!
        if (patch?.rowFillAction === "set_green" && (col.isTarget || col.srcCol >= Math.max(0, sheet.columnMap.inTimeCol))) {
          fillRgb = "00FF00";
        } else if (patch?.rowFillAction === "clear_green") {
          fillRgb = null;
        }
        if (col.isTarget && patch?.targetFontAction === "set_god_red_bold") {
          fontRgb = "CC0000";
          bold = true;
        } else if (col.isTarget && patch?.targetFontAction === "set_black_regular") {
          fontRgb = null;
          bold = false;
        }

        const safeFill = safeHex6(fillRgb);
        const safeFont = safeHex6(fontRgb);
        const styles: string[] = [];
        if (safeFill && safeFill !== "FFFFFF" && safeFill !== "000000") {
          styles.push(`background-color:#${safeFill}`);
          if (isGreenFillRgb(safeFill)) styles.push("color:#000000");
        }
        if (safeFont && safeFont !== "000000") {
          styles.push(`color:#${safeFont}`);
        }
        if (bold) styles.push("font-weight:700");

        if (col.isTarget) {
          const formulaTag = row.cellFormulas?.[col.srcCol]
            ? `<span class="settings-status-pill pill-err qa-mini-pill" title="单元格含公式: ${esc(row.cellFormulas[col.srcCol] ?? "")}">公式</span>`
            : "";
          const showFixedPreview =
            patch && patch.targetTextChanged
              ? `<div class="qa-inline-fix-preview"><span class="qa-diff-lbl">修后</span>${renderTextWithHighlightedAt(patch.finalTargetText)}</div>`
              : "";
          return `<td class="gs-cell ${stickyCls}" style="${styles.join(";")}">
            <div class="cell-pre">${formulaTag}${renderTextWithHighlightedAt(rawVal)}</div>
            ${showFixedPreview}
          </td>`;
        }

        const centerCls = col.isLine ? "gs-center" : "";
        return `<td class="gs-cell ${stickyCls} ${centerCls}" style="${styles.join(";")}"><div class="cell-pre">${esc(rawVal)}</div></td>`;
      }

      if (col.kind === "pinyin") {
        const py = report?.assist.pinyinByRow[i] ?? "";
        return `<td class="gs-cell"><div class="cell-pre qa-pinyin-cell">${renderTextWithHighlightedAt(py)}</div></td>`;
      }

      if (col.kind === "len") {
        const txt = (patch ? patch.finalTargetText : (row.rawCells[sheet.columnMap.targetCol] ?? "")).trim();
        const len = txt.length;
        const atIdx = txt.indexOf("@");
        let bg = "";
        if (len > specDoubleMax) bg = "background-color:#FF00FF;color:#000";
        else if (len > specSingleMax) bg = "background-color:#FFFF00;color:#000";
        const splitInfo =
          atIdx >= 0 ? `<div class="qa-len-sub">${atIdx}/${len - atIdx - 1}</div>` : "";
        return `<td class="gs-cell gs-center qa-col-mono" style="${bg}">${len > 0 ? `${len}${splitInfo}` : ""}</td>`;
      }

      if (col.kind === "qa_status") {
        if (!patch || rowIssues.length === 0) {
          return `<td class="gs-cell gs-center"><span class="qa-status-ok">通过</span></td>`;
        }
        const cls =
          patch.statusLabel === "已自动修复"
            ? "pill-ok"
            : patch.highestSeverity === "error"
              ? "pill-err"
              : patch.highestSeverity === "warn"
                ? "pill-warn"
                : "pill-info";
        return `<td class="gs-cell gs-center"><span class="settings-status-pill ${cls}">${esc(patch.statusLabel)}</span></td>`;
      }

      // qa_note column: show compact interactive findings + fix checkboxes right in the spreadsheet row!
      if (rowIssues.length === 0) {
        return `<td class="gs-cell"></td>`;
      }
      const itemsHtml = rowIssues
        .map((iss) => {
          const sevDot =
            iss.severity === "error"
              ? "qa-dot-err"
              : iss.severity === "warn"
                ? "qa-dot-warn"
                : "qa-dot-info";
          const cb = iss.fixKind
            ? `<input type="checkbox" data-qa-fix-id="${esc(iss.id)}" ${iss.acceptedFix ? "checked" : ""} title="勾选后在写回副本/导出时应用修复" />`
            : `<span class="qa-dot ${sevDot}"></span>`;
          const sug =
            iss.suggestedText && iss.suggestedText !== iss.originalText
              ? `<div class="qa-note-sug">建议：${esc(iss.suggestedText)}</div>`
              : "";
          return `<label class="qa-note-row" title="${esc(iss.detail)}">
            ${cb}
            <div class="qa-note-body">
              <span class="qa-note-title">${esc(iss.title)}</span>
              ${sug}
            </div>
          </label>`;
        })
        .join("");
      return `<td class="gs-cell qa-note-td">${itemsHtml}</td>`;
    });

    rowTrs.push(`
      <tr class="${rowSevCls} ${delCls}" data-qa-row="${i}">
        <th scope="row" class="gs-row-num">${row.excelRowNumber}</th>
        ${tds.join("")}
      </tr>
    `);
  }

  const colgroupHtml = `<colgroup><col style="width:46px">${cols.map((c) => `<col style="width:${c.widthPx}px">`).join("")}</colgroup>`;
  const theadHtml = `
    <thead>
      <tr>
        <th class="gs-row-num">#</th>
        ${cols.map((c, idx) => `<th class="${idx === 0 ? "gs-sticky-col" : ""}">${esc(c.label)}</th>`).join("")}
      </tr>
    </thead>
  `;

  if (rowTrs.length === 0) {
    return `<div class="qa-empty-inline">当前筛选/搜索条件下没有匹配的行。</div>`;
  }

  return `
    <table class="gs-table ${wrapCls} ${fontCls}" style="min-inline-size:${totalPx}px;width:${totalPx}px">
      ${colgroupHtml}
      ${theadHtml}
      <tbody>${rowTrs.join("")}</tbody>
    </table>
  `;
}

function renderFlatIssuesTableHtml(
  report: QaRunReport,
  filter: QaIssueFilter,
  query: string,
): string {
  const rowIssuesAll = report.issues.filter((i) => i.rowIndex >= 0);
  const filtered = rowIssuesAll.filter((iss) => qaIssueMatchesFilter(iss, filter, query));

  if (filtered.length === 0) {
    return `<div class="qa-empty-inline">当前筛选条件下没有命中任何问题项。</div>`;
  }

  return `
    <table class="qa-issue-table">
      <thead>
        <tr>
          <th style="width:52px">修复</th>
          <th style="width:94px">表格行 / Line</th>
          <th style="width:112px">级别 / 模块</th>
          <th style="width:300px">问题说明</th>
          <th>原文与建议对比</th>
        </tr>
      </thead>
      <tbody>
        ${filtered
          .map((iss) => {
            const sevLabel = iss.severity === "error" ? "错误" : iss.severity === "warn" ? "警告" : "提示";
            const sevCls = iss.severity === "error" ? "pill-err" : iss.severity === "warn" ? "pill-warn" : "pill-info";
            const fixCell = iss.fixKind
              ? `<input type="checkbox" data-qa-fix-id="${esc(iss.id)}" ${iss.acceptedFix ? "checked" : ""} title="勾选后将在写回副本/导出时自动修复" />`
              : `<span class="qa-muted-dash">—</span>`;
            return `
              <tr class="qa-row-sev-${iss.severity} ${iss.acceptedFix && iss.fixKind ? "is-fix-accepted" : ""}">
                <td class="qa-col-center">${fixCell}</td>
                <td class="qa-col-mono">
                  <div>R${iss.excelRowNumber}</div>
                  <div class="qa-sub-lineid">#${esc(iss.smartLineId)}</div>
                </td>
                <td>
                  <span class="settings-status-pill ${sevCls}">${sevLabel}</span>
                  <div class="qa-mod-tag">${esc(MODULE_LABELS[iss.module])}</div>
                </td>
                <td>
                  <div class="qa-issue-title">${esc(iss.title)}</div>
                  <div class="qa-issue-detail">${esc(iss.detail)}</div>
                </td>
                <td>
                  ${iss.originalText ? `<div class="qa-diff-orig"><span class="qa-diff-lbl">原文</span>${renderTextWithHighlightedAt(iss.originalText)}</div>` : ""}
                  ${iss.suggestedText ? `<div class="qa-diff-sug"><span class="qa-diff-lbl">建议</span>${renderTextWithHighlightedAt(iss.suggestedText)}</div>` : ""}
                </td>
              </tr>
            `;
          })
          .join("")}
      </tbody>
    </table>
  `;
}

let lastQaStageKey = "";

export function renderQaStage(container: HTMLElement, actions: QaStageActions): void {
  const qa = store.qa;

  if (qa.mode === "batch" && !qa.batchInspectingItemId) {
    renderBatchQueueStage(container, actions);
    return;
  }

  const sheet = getActiveQaSheet();
  const report = qa.report;

  // Preserve scroll position when toggling checkboxes or updating progress on the same sheet
  const stageKey = `${qa.workbook?.fileName ?? ""}::${sheet?.sheetName ?? ""}::${qa.viewMode}::${qa.filter}::${qa.batchInspectingItemId ?? ""}`;
  const prevWrap = container.querySelector<HTMLElement>(".table-wrapper");
  const keepScroll = Boolean(prevWrap) && stageKey === lastQaStageKey;
  const prevTop = keepScroll ? (prevWrap?.scrollTop ?? 0) : 0;
  const prevLeft = keepScroll ? (prevWrap?.scrollLeft ?? 0) : 0;
  lastQaStageKey = stageKey;

  // Empty state (no file imported yet) — STILL mounts LiveLogDock at bottom!
  if (!sheet) {
    container.innerHTML = `
      <main class="inspector-stage" id="qa-inspector">
        ${renderNoticeHtml()}
        ${renderBusyBannerHtml()}
        <div class="empty-guide" style="flex:1;overflow-y:auto">
          <h2>多语种字幕检查与质量终审</h2>
          <p>支持<strong>导入即预览完整字幕表</strong>，一键执行硬规则、底色/字体样式、数字排重、原定稿防删字对比、字符型语种正则、逐行拼音与 AI 双阶段终审，确认后克隆新建 <code>_已检查</code> 副本子表（绝不改原表）。</p>
          <ol>
            <li>在左侧读取 Google 表格、导入本地 <code>.xlsx / .csv</code>，或直接点「从断行区载入」；</li>
            <li>右侧立刻展示原样表格预览，在顶部点击<strong>「开始检查此表」</strong>并在底部实时查看运行日志；</li>
            <li>按需筛选与勾选一键修复后，点击「写回副本 (_已检查)」或「导出 .xlsx」。</li>
          </ol>
        </div>
        ${renderLiveLogDockHtml()}
      </main>
    `;
    bindCommonStageControls(container, actions);
    return;
  }

  const inspectingItem =
    qa.mode === "batch" && qa.batchInspectingItemId
      ? qa.batchItems.find((i) => i.id === qa.batchInspectingItemId) ?? null
      : null;
  const activeLangCode = inspectingItem?.langCode ?? qa.langCode;
  const spec = report?.langSpec ?? resolveLineBreakSpec(activeLangCode);
  const readiness = inspectingItem?.readiness ?? assessSubtitleLineBreakReadiness(sheet, spec);
  const canWriteCloud = Boolean(sheet.sourceSpreadsheetId || qa.outputSheetUrl.trim());
  const globalIssues = report ? report.issues.filter((i) => i.rowIndex < 0) : [];
  const rowIssues = report ? report.issues.filter((i) => i.rowIndex >= 0) : [];
  const unfixedIssues = rowIssues.filter((i) => !isQaIssueFixed(i));
  const unfixedErrorIssues = unfixedIssues.filter((i) => i.severity === "error");
  const unfixedWarnIssues = unfixedIssues.filter((i) => i.severity === "warn");
  const fixedIssues = rowIssues.filter((i) => isQaIssueFixed(i));
  const fixableRowIssues = rowIssues.filter((i) => Boolean(i.fixKind));
  const aiRowIssues = rowIssues.filter((i) => i.module === "ai");

  const pendingRowCount = new Set(unfixedIssues.map((i) => i.rowIndex)).size;
  const errorRowCount = new Set(unfixedErrorIssues.map((i) => i.rowIndex)).size;
  const warnRowCount = new Set(unfixedWarnIssues.map((i) => i.rowIndex)).size;
  const fixedRowCount = new Set(fixedIssues.map((i) => i.rowIndex)).size;
  const fixableRowCount = new Set(fixableRowIssues.map((i) => i.rowIndex)).size;
  const aiRowCount = new Set(aiRowIssues.map((i) => i.rowIndex)).size;
  const acceptedCount = fixedIssues.length;

  const directActionsHtml = `
    ${
      qa.batchInspectingItemId
        ? `<button type="button" id="btn-qa-back-batch" class="btn btn-compact" ${store.busy ? "disabled" : ""}>← 返回批量列表</button>`
        : ""
    }
    ${
      store.busy
        ? qa.busyKind === "checking"
          ? `<button type="button" id="btn-qa-stage-stop-inline" class="btn btn-compact">⏸ 停止检查</button>`
          : qa.busyKind === "writing"
            ? `<button type="button" class="btn btn-compact" disabled>⏳ 正在写回...</button>`
            : `<button type="button" class="btn btn-compact" disabled>⏳ 正在加载...</button>`
        : `<button type="button" id="btn-qa-stage-run" class="btn btn-compact ${!report ? "btn-primary" : ""}">
            ${icons.play}
            <span>${report ? "重新检查此表" : "开始检查此表"}</span>
          </button>`
    }
    ${
      report && canWriteCloud && !store.busy
        ? `<button type="button" id="btn-qa-stage-sync" class="btn btn-compact btn-connected" title="克隆原表新建「${esc(sheet.sheetName)}_已检查」副本">${icons.cloudSync}<span>写回副本 (_已检查)</span></button>`
        : ""
    }
    ${
      report && !store.busy
        ? `<button type="button" id="btn-qa-stage-export" class="btn btn-compact">${icons.download}<span>导出 .xlsx</span></button>`
        : ""
    }
  `;

  const filterTab = (id: QaIssueFilter, label: string, cnt?: number) => `
    <button type="button" role="tab" class="tab-btn" data-qa-filter="${id}" aria-selected="${qa.filter === id}">
      ${esc(label)}${cnt !== undefined ? ` (${cnt})` : ""}
    </button>
  `;

  const viewTabsHtml = report
    ? `
      <div class="segmented-group" role="group" aria-label="检查预览视图">
        <button type="button" class="seg-option" data-qa-view="sheet" aria-pressed="${qa.viewMode === "sheet"}">整表预览</button>
        <button type="button" class="seg-option" data-qa-view="issues" aria-pressed="${qa.viewMode === "issues"}">问题清单 (${rowIssues.length})</button>
      </div>
      <div class="tablist-scroller" role="tablist" aria-label="结果筛选">
        ${qa.viewMode === "sheet" ? filterTab("all", "全部行", sheet.rows.length) : filterTab("all", "全部问题", rowIssues.length)}
        ${qa.viewMode === "sheet" ? filterTab("problems", "待处理行", pendingRowCount) : filterTab("problems", "待处理", unfixedIssues.length)}
        ${filterTab("error", "错误", qa.viewMode === "sheet" ? errorRowCount : unfixedErrorIssues.length)}
        ${filterTab("warn", "警告", qa.viewMode === "sheet" ? warnRowCount : unfixedWarnIssues.length)}
        ${filterTab("fixed", "已修复", qa.viewMode === "sheet" ? fixedRowCount : fixedIssues.length)}
        ${filterTab("fixable", "可修复", qa.viewMode === "sheet" ? fixableRowCount : fixableRowIssues.length)}
        ${aiRowIssues.length > 0 ? filterTab("ai", "AI终审", qa.viewMode === "sheet" ? aiRowCount : aiRowIssues.length) : ""}
      </div>
    `
    : `<span class="col-chip">${
        store.busy
          ? qa.busyKind === "checking"
            ? "检查运行中..."
            : qa.busyKind === "writing"
              ? "正在写回..."
              : "正在加载表格..."
          : `原样预览 · 共 ${sheet.rows.length} 行 · 含 ${readiness.atRowCount} 处 @ · 待检查`
      }</span>`;

  const summaryChipsHtml = report
    ? `
      <div class="lb-summary-strip">
        <span class="col-chip">${esc(spec.name)}</span>
        <span class="col-chip qa-chip-err">待处理错 ${unfixedErrorIssues.length}</span>
        <span class="col-chip qa-chip-warn">警 ${unfixedWarnIssues.length}</span>
        <span class="col-chip qa-chip-fix">已修复 ${acceptedCount}/${fixableRowIssues.length}</span>
      </div>
    `
    : `<div class="lb-summary-strip"><span class="col-chip">${esc(spec.name)}</span></div>`;

  const bodyTableHtml =
    report && qa.viewMode === "issues"
      ? renderFlatIssuesTableHtml(report, qa.filter, qa.searchQuery)
      : renderSpreadsheetPreviewHtml(
          sheet,
          report,
          qa.filter,
          qa.searchQuery,
          spec.singleMax,
          spec.doubleMax,
        );

  const batchPreviewMetaBarHtml = (() => {
    if (!inspectingItem) return "";
    const allSpecs = getActiveLineBreakSpecs();
    const tabs = inspectingItem.availableTabs ?? [];
    const mainHeader = sheet.headerRows[sheet.headerRows.length - 1] ?? [];
    const colCount = Math.max(mainHeader.length, sheet.rows[0]?.rawCells.length ?? 0);
    const tabSelectHtml =
      tabs.length > 1
        ? `<label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:12px;white-space:nowrap;flex-shrink:0">
            <span style="white-space:nowrap">工作表</span>
            <select id="sel-qa-batch-sheet" class="select-input select-compact" ${store.busy ? "disabled" : ""}>
              ${tabs
                .map((t) => {
                  const tag = isLikelyLineBrokenTabTitle(t.title) ? " [已断行]" : "";
                  return `<option value="${t.sheetId}" ${t.sheetId === inspectingItem.selectedSheetId ? "selected" : ""}>${esc(t.title + tag)}</option>`;
                })
                .join("")}
            </select>
          </label>`
        : `<span class="col-chip">工作表：${esc(inspectingItem.selectedSheetTitle || sheet.sheetName)}</span>`;
    const langSelectHtml = `
      <label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:12px;white-space:nowrap;flex-shrink:0">
        <span style="white-space:nowrap">语种</span>
        <select id="sel-qa-batch-inspect-lang" class="select-input select-compact" ${store.busy ? "disabled" : ""}>
          ${allSpecs
            .map(
              (s) =>
                `<option value="${esc(s.code)}" ${s.code === inspectingItem.langCode ? "selected" : ""}>${esc(s.name)} (${esc(s.code)})</option>`,
            )
            .join("")}
        </select>
      </label>
    `;
    const targetColSelectHtml =
      colCount > 0
        ? `<label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:12px;white-space:nowrap;flex-shrink:0">
            <span style="white-space:nowrap">目标字幕列</span>
            <select id="sel-qa-batch-target-col" class="select-input select-compact" ${store.busy ? "disabled" : ""}>
              ${Array.from({ length: colCount }, (_, c) => {
                const letStr = colIndexToLetters(c);
                const h = (mainHeader[c] ?? "").trim();
                return `<option value="${c}" ${c === sheet.columnMap.targetCol ? "selected" : ""}>${esc(h ? `${letStr} 列 · ${h.slice(0, 14)}` : `${letStr} 列`)}</option>`;
              }).join("")}
            </select>
          </label>`
        : "";
    return `
      <div class="inspector-toolbar" style="border-block-end:1px solid var(--border-subtle, #e2e8f0);gap:0.6rem;flex-wrap:wrap">
        <strong style="font-size:13px;white-space:nowrap">${esc(inspectingItem.label)}</strong>
        ${inspectingItem.originalUrl ? `<span class="settings-status-pill pill-ok">已配对原底稿</span>` : `<span class="settings-status-pill pill-muted">无原底稿</span>`}
        ${tabSelectHtml}
        ${langSelectHtml}
        ${targetColSelectHtml}
      </div>
    `;
  })();

  const unbrokenGuardBannerHtml = (() => {
    if (!readiness.isLikelyUnbroken) return "";
    const switchButtonsHtml = inspectingItem
      ? (inspectingItem.availableTabs ?? [])
          .filter((t) => t.sheetId !== inspectingItem.selectedSheetId && isLikelyLineBrokenTabTitle(t.title))
          .slice(0, 3)
          .map(
            (t) =>
              `<button type="button" class="btn btn-compact btn-primary" data-qa-quick-batch-tab="${t.sheetId}" ${store.busy ? "disabled" : ""}>一键切换至「${esc(t.title)}」</button>`,
          )
          .join("")
      : (qa.workbook?.sheetNames ?? [])
          .filter((n) => n !== sheet.sheetName && isLikelyLineBrokenTabTitle(n))
          .slice(0, 3)
          .map(
            (n) =>
              `<button type="button" class="btn btn-compact btn-primary" data-qa-quick-single-tab="${esc(n)}" ${store.busy ? "disabled" : ""}>一键切换至「${esc(n)}」</button>`,
          )
          .join("");
    return `
      <div class="qa-global-alerts">
        <div class="qa-global-item is-error" style="display:flex;align-items:center;justify-content:space-between;gap:0.6rem;flex-wrap:wrap">
          <span><strong>[防误检提醒]</strong> 当前工作表「${esc(sheet.sheetName)}」${esc(readiness.summary)}。直接检查未断行原稿会产生大量无效报错并浪费 AI 额度，请先切换为已断行工作表。</span>
          ${switchButtonsHtml ? `<div style="display:inline-flex;gap:0.4rem;flex-wrap:wrap">${switchButtonsHtml}</div>` : ""}
        </div>
      </div>
    `;
  })();

  container.innerHTML = `
    <main class="inspector-stage" id="qa-inspector">
      ${renderNoticeHtml()}
      ${renderBusyBannerHtml()}

      <div class="inspector-header" style="flex-wrap:wrap;gap:0.45rem">
        <div style="display:flex;align-items:center;gap:0.4rem;min-inline-size:0;flex:1;flex-wrap:wrap">
          ${directActionsHtml}
          ${viewTabsHtml}
        </div>
        ${summaryChipsHtml}
      </div>

      ${batchPreviewMetaBarHtml}
      ${unbrokenGuardBannerHtml}

      ${
        globalIssues.length > 0
          ? `<div class="qa-global-alerts">
              ${globalIssues
                .map(
                  (g) => `<div class="qa-global-item is-${g.severity}">
                    <strong>[${esc(g.smartLineId)}] ${esc(g.title)}</strong>：${esc(g.detail)}
                  </div>`,
                )
                .join("")}
            </div>`
          : ""
      }

      <div class="inspector-toolbar">
        <div style="display:flex;align-items:center;gap:0.5rem;flex:1;min-inline-size:170px;max-inline-size:290px">
          <input
            type="search"
            id="qa-search-input"
            class="text-input"
            placeholder="搜索行号、原文、英文或检查备注..."
            value="${esc(qa.searchQuery)}"
          />
        </div>
        <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap">
          ${
            report && report.stats.fixableCount > 0
              ? `<button type="button" id="btn-qa-accept-safe" class="btn btn-compact">全选安全修复</button>
                 <button type="button" id="btn-qa-reject-all" class="btn btn-compact">清空修复</button>`
              : ""
          }
          <div class="segmented-group" role="group" aria-label="单元格换行">
            <button type="button" class="seg-option" data-qa-wrap="wrap" aria-pressed="${store.tableWrapMode === "wrap"}">换行</button>
            <button type="button" class="seg-option" data-qa-wrap="nowrap" aria-pressed="${store.tableWrapMode === "nowrap"}">单行</button>
          </div>
          <div class="segmented-group" role="group" aria-label="表格字号">
            <button type="button" class="seg-option" data-qa-font="sm" aria-pressed="${store.tableFontSize === "sm"}">小</button>
            <button type="button" class="seg-option" data-qa-font="md" aria-pressed="${store.tableFontSize === "md"}">中</button>
            <button type="button" class="seg-option" data-qa-font="lg" aria-pressed="${store.tableFontSize === "lg"}">大</button>
          </div>
        </div>
      </div>

      <div class="table-wrapper" style="flex:1">
        ${bodyTableHtml}
      </div>

      ${renderLiveLogDockHtml()}
    </main>
  `;

  if (keepScroll) {
    const newWrap = container.querySelector<HTMLElement>(".table-wrapper");
    if (newWrap) {
      newWrap.scrollTop = prevTop;
      newWrap.scrollLeft = prevLeft;
    }
  }

  bindCommonStageControls(container, actions);
  container.querySelector("#btn-qa-back-batch")?.addEventListener("click", () => {
    store.qa.batchInspectingItemId = null;
    notifyStateChanged();
  });
  if (inspectingItem) {
    container.querySelector<HTMLSelectElement>("#sel-qa-batch-sheet")?.addEventListener("change", (e) => {
      const sid = parseInt((e.target as HTMLSelectElement).value, 10);
      if (!Number.isNaN(sid)) {
        actions.onSwitchBatchItemSheet(inspectingItem.id, sid);
      }
    });
    container.querySelector<HTMLSelectElement>("#sel-qa-batch-inspect-lang")?.addEventListener("change", (e) => {
      actions.onChangeBatchItemLang(inspectingItem.id, (e.target as HTMLSelectElement).value);
    });
    container.querySelector<HTMLSelectElement>("#sel-qa-batch-target-col")?.addEventListener("change", (e) => {
      const col = parseInt((e.target as HTMLSelectElement).value, 10);
      if (!Number.isNaN(col)) {
        actions.onChangeBatchItemTargetCol(inspectingItem.id, col);
      }
    });
    container.querySelectorAll<HTMLButtonElement>("[data-qa-quick-batch-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = parseInt(btn.dataset.qaQuickBatchTab || "", 10);
        if (!Number.isNaN(sid)) {
          actions.onSwitchBatchItemSheet(inspectingItem.id, sid);
        }
      });
    });
  } else {
    container.querySelectorAll<HTMLButtonElement>("[data-qa-quick-single-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.dataset.qaQuickSingleTab;
        if (name) actions.onSwitchSingleSheet(name);
      });
    });
  }
  container.querySelector("#btn-qa-stage-run")?.addEventListener("click", actions.onRunQa);
  container.querySelector("#btn-qa-stage-stop-inline")?.addEventListener("click", actions.onPauseQa);
  container.querySelector("#btn-qa-stage-sync")?.addEventListener("click", actions.onSyncGoogleSheet);
  container.querySelector("#btn-qa-stage-export")?.addEventListener("click", actions.onExportXlsx);
  container.querySelector("#btn-qa-accept-safe")?.addEventListener("click", actions.onAcceptAllSafeFixes);
  container.querySelector("#btn-qa-reject-all")?.addEventListener("click", actions.onRejectAllFixes);

  container.querySelectorAll<HTMLButtonElement>("[data-qa-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.qa.viewMode = btn.dataset.qaView as QaViewMode;
      notifyStateChanged();
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-qa-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.qa.filter = btn.dataset.qaFilter as QaIssueFilter;
      notifyStateChanged();
    });
  });

  const renderActiveQaBodyHtml = () =>
    store.qa.report && store.qa.viewMode === "issues"
      ? renderFlatIssuesTableHtml(store.qa.report, store.qa.filter, store.qa.searchQuery)
      : renderSpreadsheetPreviewHtml(
          sheet,
          store.qa.report,
          store.qa.filter,
          store.qa.searchQuery,
          spec.singleMax,
          spec.doubleMax,
        );

  const qaSearchInp = container.querySelector<HTMLInputElement>("#qa-search-input");
  const qaTableWrap = container.querySelector<HTMLElement>(".table-wrapper");
  let qaComposing = false;
  let qaSearchTimer: ReturnType<typeof setTimeout> | null = null;

  const applyQaSearchNow = () => {
    if (!qaSearchInp || !qaTableWrap) return;
    store.qa.searchQuery = qaSearchInp.value;
    qaTableWrap.innerHTML = renderActiveQaBodyHtml();
    qaTableWrap.scrollTop = 0;
  };

  qaSearchInp?.addEventListener("compositionstart", () => {
    qaComposing = true;
  });
  qaSearchInp?.addEventListener("compositionend", () => {
    qaComposing = false;
    if (qaSearchTimer !== null) clearTimeout(qaSearchTimer);
    qaSearchTimer = setTimeout(applyQaSearchNow, 60);
  });
  qaSearchInp?.addEventListener("input", () => {
    if (qaComposing) return;
    if (qaSearchTimer !== null) clearTimeout(qaSearchTimer);
    qaSearchTimer = setTimeout(applyQaSearchNow, 100);
  });

  container.querySelectorAll<HTMLButtonElement>("[data-qa-wrap]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextWrapMode = btn.dataset.qaWrap === "nowrap" ? "nowrap" : "wrap";
      if (store.tableWrapMode === nextWrapMode) return;
      store.tableWrapMode = nextWrapMode;
      schedulePersistWorkbenchPrefs();
      container.querySelectorAll<HTMLButtonElement>("[data-qa-wrap]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b.dataset.qaWrap === nextWrapMode));
      });
      const tbl = qaTableWrap?.querySelector<HTMLElement>(".gs-table");
      if (tbl) {
        tbl.classList.toggle("is-nowrap", nextWrapMode === "nowrap");
        tbl.classList.toggle("is-wrap", nextWrapMode === "wrap");
      } else {
        notifyStateChanged();
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-qa-font]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextFont = btn.dataset.qaFont as TableFontSize;
      if (store.tableFontSize === nextFont) return;
      store.tableFontSize = nextFont;
      schedulePersistWorkbenchPrefs();
      container.querySelectorAll<HTMLButtonElement>("[data-qa-font]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b.dataset.qaFont === nextFont));
      });
      const tbl = qaTableWrap?.querySelector<HTMLElement>(".gs-table");
      if (tbl) {
        tbl.classList.remove("font-sm", "font-md", "font-lg");
        tbl.classList.add(`font-${nextFont}`);
      } else {
        notifyStateChanged();
      }
    });
  });

  qaTableWrap?.addEventListener("change", (e) => {
    const cb = (e.target as HTMLElement | null)?.closest<HTMLInputElement>("input[data-qa-fix-id]");
    if (cb?.dataset.qaFixId) {
      actions.onToggleIssueFix(cb.dataset.qaFixId);
    }
  });
}
