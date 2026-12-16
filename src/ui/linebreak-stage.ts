import { resolveLineBreakSpec } from "../linebreak/presets";
import type { ProcessedSubtitleRow } from "../linebreak/types";
import {
  colIndexToLetters,
  resolveTemplateColumnPlan,
} from "../linebreak/xlsx-writer";
import { icons } from "./icons";
import {
  bindLiveLogDockEvents,
  renderLiveLogDockHtml,
  renderLiveProgressBannerHtml,
} from "./live-log-dock";
import {
  getActiveAiModelName,
  type LineBreakRowFilter,
  notifyStateChanged,
  saveLineBreakColPrefs,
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

function safeCssFontName(fontFamily: string | undefined): string {
  return String(fontFamily || "")
    .replace(/[^a-zA-Z0-9\s\-_.,\u4e00-\u9fff]/g, "")
    .trim()
    .slice(0, 64);
}

function renderSubtitleWithHighlightedAt(text: string): string {
  return esc(text).replace(/@/g, '<span class="lb-at-mark">@</span>');
}

export interface LineBreakStageActions {
  onEditScreenText: (
    sourceRowIdx: number,
    screenIdx: number,
    newText: string,
    skipNotify?: boolean,
  ) => void;
  onSplitScreen: (sourceRowIdx: number, screenIdx: number) => void;
  onMergeScreen: (sourceRowIdx: number, screenIdx: number) => void;
  onRunSingle?: () => void;
  onResumeSingle?: () => void;
  onPauseRun?: () => void;
  onSyncSingleGoogleSheet?: () => void;
  onExportSingleXlsx?: () => void;
  onOpenGeminiSettings?: () => void;
  onRunInspectingBatchItem?: (itemId: string) => void;
  onWriteInspectingBatchItem?: (itemId: string) => void;
  onExportInspectingBatchXlsx?: (itemId: string) => void;
}

function matchesFilter(row: ProcessedSubtitleRow, filter: LineBreakRowFilter): boolean {
  if (filter === "all") return true;
  if (filter === "changed") {
    return (
      row.status === "broken_same_screen" ||
      row.status === "split_multi_screen" ||
      row.status === "citation_broken" ||
      row.status === "compact_kept_double"
    );
  }
  if (filter === "review") {
    return (
      Boolean(row.reviewNote) ||
      row.status === "review_warning" ||
      row.status === "soft_kept_single" ||
      row.status === "compact_kept_double"
    );
  }
  if (filter === "special") {
    return row.status === "skip_green" || row.category === "citation_same_screen";
  }
  return true;
}

function evalFormulaDisplay(
  subText: string,
  singleMax: number,
  doubleMax: number,
): Array<{ val: string; cfBg: string | null }> {
  const len = subText.length;
  const atIdx = subText.indexOf("@");

  const cfColorForNum = (n: number): string | null => {
    if (n > doubleMax) return "#FF00FF";
    if (n > singleMax) return "#FFFF00";
    return null;
  };

  const hCell = { val: String(len), cfBg: cfColorForNum(len) };
  if (len <= singleMax) {
    return [hCell, { val: "L", cfBg: null }, { val: "L", cfBg: null }];
  }
  if (atIdx >= 0) {
    const leftLen = atIdx;
    const rightLen = len - atIdx - 1;
    return [
      hCell,
      { val: String(leftLen), cfBg: cfColorForNum(leftLen) },
      { val: String(rightLen), cfBg: cfColorForNum(rightLen) },
    ];
  }
  return [hCell, { val: "#VALUE!", cfBg: null }, { val: "#VALUE!", cfBg: null }];
}

function defaultColPixelWidth(excelWidth: number | null, outCol: number, targetCol: number): number {
  if (excelWidth !== null && excelWidth > 0) {
    return Math.max(48, Math.round(excelWidth * 8.2));
  }
  if (outCol === targetCol) return 260;
  return 96;
}

let lastRenderedStageKey = "";

export function renderLineBreakStage(
  container: HTMLElement,
  actions: LineBreakStageActions,
): void {
  const lb = store.lineBreak;
  const wb = lb.workbook;
  const activeSheet = wb ? wb.sheets[wb.activeSheetName] : null;
  const run = lb.run;

  // If the user is actively typing inside a subtitle cell while background batch workers fire progress updates,
  // skip clobbering the DOM so their cursor/typing is never interrupted!
  const activeEl = document.activeElement as HTMLElement | null;
  if (
    activeEl &&
    container.contains(activeEl) &&
    activeEl.classList.contains("lb-subtitle-edit") &&
    lb.batchRunning
  ) {
    return;
  }

  const wasPopoverOpen = Boolean(
    container.querySelector("#lb-col-vis-popover:popover-open"),
  );
  const currentStageKey = `${wb?.fileName ?? ""}::${wb?.activeSheetName ?? ""}::${lb.filter}::${lb.batchInspectingItemId ?? ""}`;
  const prevWrap = container.querySelector<HTMLElement>(".table-wrapper");
  const shouldRestoreScroll = Boolean(prevWrap) && currentStageKey === lastRenderedStageKey;
  const prevScrollTop = shouldRestoreScroll ? (prevWrap?.scrollTop ?? 0) : 0;
  const prevScrollLeft = shouldRestoreScroll ? (prevWrap?.scrollLeft ?? 0) : 0;
  lastRenderedStageKey = currentStageKey;

  const noticeHtml = store.notice
    ? `
      <div class="notice-bar ${store.notice.type === "error" ? "notice-error" : "notice-info"}" role="status">
        <span>${esc(store.notice.message)}</span>
        <button type="button" id="btn-dismiss-lb-notice" class="seg-option">关闭</button>
      </div>`
    : "";

  if (!activeSheet) {
    const emptyBusyBanner = store.busy
      ? renderLiveProgressBannerHtml({
          labelId: "lb-empty-progress-lbl",
          text: store.progressText || "正在读取表格...",
          percent: store.progressPercent > 0 ? store.progressPercent : null,
          subHint: `模型 ${getActiveAiModelName()}`,
        })
      : "";
    container.innerHTML = `
      <main class="inspector-stage" id="linebreak-inspector">
        ${noticeHtml}
        ${emptyBusyBanner}
        <div class="empty-guide" style="flex:1;overflow-y:auto">
          <h2>多语种字幕自动断行工作台</h2>
          <p>支持单表精修与总表批量（均采用<strong>「先生成断行预览核对 → 确认无误后再写入 Google 表格」</strong>两步确认流），原表颜色、粗体、字体与公式条件格式 100% 保留。</p>
          <ol>
            <li>在左侧选择「单表精修」或「总表批量」读取 Google 表格或导入本地 <code>.xlsx / .csv</code>；</li>
            <li>可在<strong>预览窗口顶部直接点击「开始断行此表」</strong>，实时查看顶部进度条与底部运行日志；</li>
            <li>核对无误后点击「确认写入 Google 表格」或「导出 Excel (.xlsx)」。</li>
          </ol>
        </div>
        ${renderLiveLogDockHtml()}
      </main>
    `;
    container
      .querySelector("#btn-dismiss-lb-notice")
      ?.addEventListener("click", () => {
        store.notice = null;
        notifyStateChanged();
      });
    bindLiveLogDockEvents(container);
    return;
  }

  const spec = run?.langSpec ?? resolveLineBreakSpec(lb.langCode);
  const includeCharFormulas =
    spec.mode === "char" || activeSheet.detectedFormulaCols.length >= 3;
  const plan = resolveTemplateColumnPlan(activeSheet, includeCharFormulas);
  const formulaCols = plan.formulaCols;
  const formulaPosMap = new Map<number, 0 | 1 | 2>();
  if (formulaCols) {
    formulaPosMap.set(formulaCols[0], 0);
    formulaPosMap.set(formulaCols[1], 1);
    formulaPosMap.set(formulaCols[2], 2);
  }

  const headerRows =
    activeSheet.headerRows.length > 0
      ? activeSheet.headerRows
      : [
          Array(plan.totalOutCols).fill(""),
          ["Line", "In Time", "Out Time", "Character", "Chinese", "English（标you）", "Target Language"],
        ];
  const mainHeaderRow = headerRows[headerRows.length - 1] ?? [];

  const describeColLabel = (outCol: number): string => {
    const letStr = colIndexToLetters(outCol);
    const fPos = formulaPosMap.get(outCol);
    if (fPos === 0) return `${letStr} · 总字符数`;
    if (fPos === 1) return `${letStr} · @前字数`;
    if (fPos === 2) return `${letStr} · @后字数`;
    if (outCol === plan.outReviewCol) return `${letStr} · 核对备注`;
    const srcCol = plan.outToSrcCol[outCol];
    const hText = srcCol >= 0 ? (mainHeaderRow[srcCol] ?? "").trim() : "";
    return hText ? `${letStr} · ${hText}` : `${letStr} · 空白列`;
  };

  const userHiddenSet = new Set(lb.userHiddenCols);
  // Ensure Col A (frozen Line col, index 0) and Col G (Target Language) stay visible
  const isLockedVisibleCol = (outCol: number) => outCol === 0 || outCol === plan.outTargetCol;

  const visibleOutCols: number[] = [];
  for (let c = 0; c < plan.totalOutCols; c += 1) {
    const letStr = colIndexToLetters(c);
    if (isLockedVisibleCol(c)) {
      visibleOutCols.push(c);
      continue;
    }
    if (plan.colHidden[c] && !lb.showHiddenCols) continue;
    if (userHiddenSet.has(letStr)) continue;
    visibleOutCols.push(c);
  }

  const colMap = activeSheet.columnMap;
  const allRows = activeSheet.rows;
  const isRtl = spec.dir === "rtl";

  const countAll = allRows.length;
  const countChanged = run
    ? run.results.filter((r) => matchesFilter(r, "changed")).length
    : 0;
  const countReview = run
    ? run.results.filter((r) => matchesFilter(r, "review")).length
    : 0;
  const countSpecial = run
    ? run.results.filter((r) => matchesFilter(r, "special")).length
    : allRows.filter(
        (r) =>
          colMap.characterCol >= 0 &&
          /^subtitle$/i.test((r.rawCells[colMap.characterCol] || "").trim()),
      ).length;

  const isCenteredSrcCol = (srcCol: number): boolean =>
    srcCol === colMap.lineCol ||
    srcCol === colMap.inTimeCol ||
    srcCol === colMap.outTimeCol ||
    srcCol === colMap.characterCol;

  // Build frozen header rows (Row 1 + Row 2) with sticky Column 1 (visIdx === 0) & drag resizers!
  const frozenHeaderTrs: string[] = [];
  headerRows.forEach((hRow, hIdx) => {
    const sheetRowNum = hIdx + 1;
    const isLastFrozen = hIdx === headerRows.length - 1;
    const hFills = activeSheet.headerFillRgb[hIdx] ?? [];
    const hFonts = activeSheet.headerFontRgb?.[hIdx] ?? [];
    const hBolds = activeSheet.headerBold[hIdx] ?? [];
    const targetHeaderVal = hRow[colMap.targetCol] ?? "";
    const fDisplays = formulaCols
      ? evalFormulaDisplay(targetHeaderVal, spec.singleMax, spec.doubleMax)
      : [];

    const tds = visibleOutCols.map((outCol, visIdx) => {
      const colLet = colIndexToLetters(outCol);
      const stickyFirstCls = visIdx === 0 ? "gs-sticky-col-first" : "";
      const resizerHtml = isLastFrozen
        ? `<span class="col-resizer" data-lb-resize-col="${colLet}" data-lb-vis-idx="${visIdx}" title="按住左右拖动调整 ${colLet} 列宽度"></span>`
        : "";

      const fPos = formulaPosMap.get(outCol);
      if (fPos !== undefined) {
        const fd = fDisplays[fPos];
        const bgStyle = fd.cfBg ? `background-color:${fd.cfBg};color:#101822;` : "";
        const fillCls = fd.cfBg ? "gs-has-fill" : "";
        return `<th scope="col" class="gs-frozen-cell gs-cell-center ${stickyFirstCls} ${fillCls} ${isLastFrozen ? "gs-freeze-bottom" : ""}" style="${bgStyle}font-weight:400">${esc(fd.val)}${resizerHtml}</th>`;
      }
      const srcCol = plan.outToSrcCol[outCol];
      const isReviewCol = outCol === plan.outReviewCol;
      const val = isReviewCol
        ? isLastFrozen
          ? (srcCol >= 0 && (hRow[srcCol] ?? "").trim() ? hRow[srcCol] : "核对备注")
          : ""
        : srcCol >= 0
          ? (hRow[srcCol] ?? "")
          : "";
      const fillHex = safeHex6(srcCol >= 0 ? hFills[srcCol] : null);
      const fontHex = safeHex6(srcCol >= 0 ? hFonts[srcCol] : null);
      const bold = srcCol >= 0 ? (hBolds[srcCol] ?? isLastFrozen) : isLastFrozen;
      const styles: string[] = [];
      if (fillHex) {
        styles.push(`background-color:#${fillHex}`, `color:#101822`);
      }
      if (fontHex && !fillHex) {
        styles.push(`color:#${fontHex}`);
      }
      styles.push(`font-weight:${bold ? "700" : "400"}`);
      const fillCls = fillHex ? "gs-has-fill" : "";
      return `<th scope="col" class="gs-frozen-cell gs-cell-center ${stickyFirstCls} ${fillCls} ${isLastFrozen ? "gs-freeze-bottom" : ""}" style="${esc(styles.join(";"))}">${esc(val)}${resizerHtml}</th>`;
    });

    frozenHeaderTrs.push(`
      <tr class="gs-frozen-row ${isLastFrozen ? "gs-frozen-row-main" : `gs-frozen-row-${hIdx}`}">
        <th scope="row" class="gs-row-num gs-frozen-rownum ${isLastFrozen ? "gs-freeze-bottom" : ""}">${sheetRowNum}</th>
        ${tds.join("")}
      </tr>
    `);
  });

  // Build data rows (Row 3 .. N) with sticky Column 1 (visIdx === 0)
  const buildDataTbodyHtml = (searchRaw: string, activeFilter: LineBreakRowFilter): string => {
    const activeRun = store.lineBreak.run;
    const q = searchRaw.trim().toLowerCase();
    const trs: string[] = [];
    let currentExcelRow = headerRows.length + 1;
    let splitGroupCounter = 0;

    for (const srcRow of allRows) {
      const proc = activeRun?.results[srcRow.rowIndex];
      const screens = proc?.screens.length
        ? proc.screens
        : [{ text: srcRow.rawCells[colMap.targetCol] ?? "" }];

      const rowVisibleByFilter = !proc || matchesFilter(proc, activeFilter);
      const matchesSearch =
        !q ||
        `${srcRow.rawCells.join(" ")} ${screens.map((s) => s.text).join(" ")}`
          .toLowerCase()
          .includes(q);

      const targetBold = Boolean(srcRow.cellBold[colMap.targetCol]);
      const targetFontHex = srcRow.cellFontRgb?.[colMap.targetCol] ?? null;
      const isMultiScreenRow = !srcRow.isGreenHighlight && screens.length > 1;
      const isManualRow = Boolean(proc?.manuallyEdited);
      const isLatestManualRow = isManualRow && store.lineBreak.lastManualRowIndex === srcRow.rowIndex;
      const splitGroupParity = isMultiScreenRow
        ? ((++splitGroupCounter) % 2 === 1 ? "a" : "b")
        : null;

      screens.forEach((sc, sIdx) => {
        const displayRowNum = currentExcelRow;
        currentExcelRow += 1;

        if (!rowVisibleByFilter || !matchesSearch) return;

        const isSplitInserted = sIdx > 0;
        const isSplitEnd = isMultiScreenRow && sIdx === screens.length - 1;
        const isMultiScreenGroup = isMultiScreenRow;
        const subText = sc.text;
        const fDisplays = formulaCols
          ? evalFormulaDisplay(subText, spec.singleMax, spec.doubleMax)
          : [];

        const cellsHtml = visibleOutCols.map((outCol, visIdx) => {
          const colLet = colIndexToLetters(outCol);
          const stickyFirstCls = visIdx === 0 ? "gs-sticky-col-first" : "";
          const fPos = formulaPosMap.get(outCol);
          if (fPos !== undefined) {
            const fd = fDisplays[fPos];
            const bgStyle = fd.cfBg ? `background-color:${fd.cfBg};color:#101822;` : "";
            const fillCls = fd.cfBg ? "gs-has-fill" : "";
            return `<td data-col="${colLet}" data-formula-pos="${fPos}" class="gs-cell gs-cell-center gs-cell-formula ${stickyFirstCls} ${fillCls}" style="${bgStyle}">${esc(fd.val)}</td>`;
          }

          const srcCol = plan.outToSrcCol[outCol];
          const isTarget = outCol === plan.outTargetCol;

          if (isTarget) {
            const fillHex = safeHex6(
              srcCol >= 0
                ? (srcRow.cellFillRgb[srcCol] ?? (srcRow.isGreenHighlight ? "00FF00" : null))
                : null,
            );
            const safeTargetFontHex = safeHex6(targetFontHex);
            const safeFont = safeCssFontName(spec.fontFamily);
            const styles: string[] = [];
            if (safeFont) {
              styles.push(`font-family:'${safeFont}',var(--font-sans)`);
            }
            if (fillHex) {
              styles.push(`background-color:#${fillHex}`, `color:#101822`);
            } else if (safeTargetFontHex) {
              styles.push(`color:#${safeTargetFontHex}`);
            }
            if (targetBold) styles.push("font-weight:700");

            const canAdjust = Boolean(activeRun);
            const hoverControls = canAdjust
              ? `<span class="gs-hover-tools">
                  <button type="button" class="gs-micro-btn" data-split-row="${srcRow.rowIndex}" data-split-sc="${sIdx}" title="在下方插入新行拆分为两屏">+分屏</button>
                  ${
                    isSplitInserted
                      ? `<button type="button" class="gs-micro-btn" data-merge-row="${srcRow.rowIndex}" data-merge-sc="${sIdx}" title="合并回上一屏">↑合屏</button>`
                      : ""
                  }
                </span>`
              : "";

            const fillCls = fillHex ? "gs-has-fill" : "";
            const manualCellCls = isManualRow ? "gs-cell-manual-edited" : "";
            return `
              <td data-col="${colLet}" class="gs-cell gs-target-td ${stickyFirstCls} ${fillCls} ${manualCellCls}" style="${esc(styles.join(";"))}" ${isRtl ? 'dir="rtl"' : ""}>
                <div
                  class="editable-cell cell-pre lb-subtitle-edit"
                  contenteditable="${activeRun ? "true" : "false"}"
                  spellcheck="false"
                  data-src-row="${srcRow.rowIndex}"
                  data-screen-idx="${sIdx}"
                >${renderSubtitleWithHighlightedAt(subText)}</div>
                ${hoverControls}
              </td>`;
          }

          if (outCol === plan.outReviewCol) {
            const noteVal = !isSplitInserted ? (proc?.reviewNote ?? "") : "";
            const fillHex = !isSplitInserted && srcRow.isGreenHighlight ? "00FF00" : null;
            const styles: string[] = [];
            if (fillHex) {
              styles.push(`background-color:#${fillHex}`, `color:#101822`);
            } else if (noteVal) {
              styles.push("color:#b42318", "font-weight:500");
            }
            const fillCls = fillHex ? "gs-has-fill" : "";
            return `<td data-col="${colLet}" data-review-cell="1" class="gs-cell ${stickyFirstCls} ${fillCls}" style="${styles.join(";")}"><div class="cell-pre">${esc(noteVal)}</div></td>`;
          }

          const rawVal = !isSplitInserted && srcCol >= 0 ? (srcRow.rawCells[srcCol] ?? "") : "";
          const displayVal =
            srcCol === colMap.lineCol ? rawVal.replace(/\.0$/, "") : rawVal;
          const fillHex = safeHex6(!isSplitInserted && srcCol >= 0 ? srcRow.cellFillRgb[srcCol] : null);
          const fontHex = safeHex6(!isSplitInserted && srcCol >= 0 ? (srcRow.cellFontRgb?.[srcCol] ?? null) : null);
          const bold = !isSplitInserted && srcCol >= 0 ? Boolean(srcRow.cellBold[srcCol]) : false;

          const styles: string[] = [];
          if (fillHex) {
            styles.push(`background-color:#${fillHex}`, `color:#101822`);
          } else if (fontHex) {
            styles.push(`color:#${fontHex}`);
          }
          if (bold) styles.push("font-weight:700");

          const centerCls = isCenteredSrcCol(srcCol) ? "gs-cell-center" : "";
          const fillCls = fillHex ? "gs-has-fill" : "";

          // Enhanced Frozen Col A (Line) visual hierarchy for multi-screen split groups & manual edit tag
          if (visIdx === 0 && (isMultiScreenGroup || isManualRow)) {
            const manualTagHtml =
              isManualRow && !isSplitInserted
                ? `<span class="lb-manual-badge" title="人工手动调整过断行或分屏">人工</span>`
                : "";
            if (isMultiScreenGroup) {
              const innerHtml = !isSplitInserted
                ? `<div class="lb-line-group-head"><span class="lb-line-num">${esc(displayVal || `#${srcRow.rowIndex + 1}`)}</span><span class="lb-screen-pill">屏1/${screens.length}</span>${manualTagHtml}</div>`
                : `<div class="lb-line-group-child"><span class="lb-tree-branch">${isSplitEnd ? "└" : "├"}</span><span class="lb-screen-pill lb-screen-pill-cont">屏${sIdx + 1}/${screens.length}</span></div>`;
              return `<td data-col="${colLet}" class="gs-cell ${stickyFirstCls} ${centerCls} ${fillCls}" style="${styles.join(";")}">${innerHtml}</td>`;
            }
            return `<td data-col="${colLet}" class="gs-cell ${stickyFirstCls} ${centerCls} ${fillCls}" style="${styles.join(";")}"><div class="lb-line-group-head"><span class="lb-line-num">${esc(displayVal)}</span>${manualTagHtml}</div></td>`;
          }

          return `<td data-col="${colLet}" class="gs-cell ${stickyFirstCls} ${centerCls} ${fillCls}" style="${styles.join(";")}"><div class="cell-pre">${esc(displayVal)}</div></td>`;
        });

        const rowClasses: string[] = [];
        if (isMultiScreenGroup && splitGroupParity) {
          rowClasses.push("gs-split-row", `gs-split-group-${splitGroupParity}`);
          rowClasses.push(isSplitInserted ? "gs-split-cont" : "gs-split-first");
          if (!isSplitInserted) rowClasses.push("gs-split-start");
          if (isSplitEnd) rowClasses.push("gs-split-end");
        }
        if (isManualRow) {
          rowClasses.push("gs-row-manual");
          if (isLatestManualRow) rowClasses.push("gs-row-manual-latest");
        }

        trs.push(`
          <tr class="${rowClasses.join(" ")}" data-row-src="${srcRow.rowIndex}" data-row-sc="${sIdx}">
            <th scope="row" class="gs-row-num">${displayRowNum}</th>
            ${cellsHtml.join("")}
          </tr>
        `);
      });
    }

    if (trs.length === 0) {
      return `<tr><td colspan="${visibleOutCols.length + 1}" style="padding:2rem;text-align:center;color:var(--text-muted)">当前筛选条件下暂无匹配行</td></tr>`;
    }
    return trs.join("");
  };

  const initialTbodyHtml = buildDataTbodyHtml(lb.searchQuery, lb.filter);

  const colWidthsPx = visibleOutCols.map((outCol) => {
    const colLet = colIndexToLetters(outCol);
    return (
      lb.customColWidths[colLet] ??
      defaultColPixelWidth(plan.colWidths[outCol], outCol, plan.outTargetCol)
    );
  });
  const totalTablePx = 46 + colWidthsPx.reduce((a, b) => a + b, 0);
  const hasCustomWidths = Object.keys(lb.customColWidths).length > 0;

  // Build column checklist items inside Popover
  const standardColsList: number[] = [];
  const origHiddenColsList: number[] = [];
  for (let c = 0; c < plan.totalOutCols; c += 1) {
    if (isLockedVisibleCol(c)) continue;
    if (plan.colHidden[c]) origHiddenColsList.push(c);
    else standardColsList.push(c);
  }

  const colCheckboxesHtml = standardColsList
    .map((c) => {
      const colLet = colIndexToLetters(c);
      const checked = !userHiddenSet.has(colLet);
      return `
        <label class="col-vis-check-item">
          <input type="checkbox" data-toggle-col-let="${colLet}" ${checked ? "checked" : ""} />
          <span>${esc(describeColLabel(c))}</span>
        </label>`;
    })
    .join("");

  const pausedBannerHtml =
    lb.singlePausedProgress && !store.busy
      ? `<div class="notice-bar notice-error" role="region" aria-label="单表断点续跑提示">
          <span>当前表格已安全保存中途断点（已完成 <strong>${lb.singlePausedProgress.done}/${lb.singlePausedProgress.total}</strong> 条待断行字幕）。更换/添加可用 Key 后点击右侧即可从断点接续处理！</span>
          <div style="display:flex;gap:0.4rem;flex-shrink:0">
            <button type="button" id="btn-single-open-keys" class="btn btn-compact">${icons.key}<span>更换/添加 Key</span></button>
            <button type="button" id="btn-single-resume-now" class="btn btn-compact btn-primary">${icons.play}<span>继续接续处理</span></button>
          </div>
        </div>`
      : "";

  const inspectingBatchItem = lb.batchInspectingItemId
    ? lb.batchQueue?.items.find((it) => it.id === lb.batchInspectingItemId)
    : undefined;
  const manualCount = run ? run.results.filter((r) => r.manuallyEdited).length : 0;

  const isInspectingBatchRunning =
    inspectingBatchItem?.status === "running" || inspectingBatchItem?.status === "writing";
  const isSingleSheetRunning = !inspectingBatchItem && store.busy;
  const isCurrentPreviewBusy = Boolean(isInspectingBatchRunning || isSingleSheetRunning);

  let liveProgressHtml = "";
  if (isInspectingBatchRunning && inspectingBatchItem) {
    const pct =
      inspectingBatchItem.status === "writing"
        ? 92
        : inspectingBatchItem.totalAiRows > 0
          ? Math.max(
              5,
              Math.min(
                98,
                Math.round((inspectingBatchItem.doneAiRows / inspectingBatchItem.totalAiRows) * 100),
              ),
            )
          : null;
    const progressTitle =
      inspectingBatchItem.status === "writing"
        ? `正在写回云端表格「${inspectingBatchItem.label}」...`
        : inspectingBatchItem.totalAiRows > 0
          ? `正在断行「${inspectingBatchItem.label}」：已完成 ${inspectingBatchItem.doneAiRows} / ${inspectingBatchItem.totalAiRows} 条 AI 精修字幕`
          : `正在预筛并请求 AI 断行「${inspectingBatchItem.label}」...`;
    liveProgressHtml = renderLiveProgressBannerHtml({
      labelId: "lb-stage-batch-item-prog",
      text: lb.batchProgressText || progressTitle,
      percent: pct,
      subHint: `全量 AI · ${store.geminiModel}`,
      pauseButtonId: inspectingBatchItem.status === "running" ? "btn-stage-pause-run" : undefined,
      pauseLabel: "暂停断行",
    });
  } else if (isSingleSheetRunning) {
    liveProgressHtml = renderLiveProgressBannerHtml({
      labelId: "lb-stage-single-prog",
      text: store.progressText || `正在执行 ${spec.name} 字幕断行...`,
      percent: store.progressPercent > 0 ? store.progressPercent : null,
      subHint: `全量 AI · ${getActiveAiModelName()}`,
      pauseButtonId: "btn-stage-pause-run",
      pauseLabel: "暂停并存断点",
    });
  }

  let stageDirectActionsHtml = "";
  if (inspectingBatchItem) {
    const runBtnLabel =
      inspectingBatchItem.status === "paused_key"
        ? `继续断点断行 (${inspectingBatchItem.doneAiRows}/${inspectingBatchItem.totalAiRows})`
        : run
          ? "重新断行此表"
          : "开始断行此表";
    const runBtnPrimaryCls = !run ? "btn-primary" : "";
    stageDirectActionsHtml = `
      <button type="button" id="btn-back-to-batch-queue" class="btn btn-compact">← 返回批量列表</button>
      ${
        isInspectingBatchRunning
          ? `<button type="button" id="btn-stage-inline-pause" class="btn btn-compact">⏸ 暂停断行</button>`
          : `<button type="button" id="btn-run-inspecting-batch" class="btn btn-compact ${runBtnPrimaryCls}" title="直接对当前预览的这篇表格执行断行并实时刷新预览">${icons.play}<span>${esc(runBtnLabel)}</span></button>`
      }
      ${
        run && !isInspectingBatchRunning
          ? `<button type="button" id="btn-write-inspecting-batch" class="btn btn-compact btn-connected" title="确认无误，立即写回该原表新建 _已断行">${icons.cloudSync}<span>确认写入此表</span></button>
             <button type="button" id="btn-export-inspecting-batch" class="btn btn-compact" title="导出当前断行稿为本地 .xlsx">${icons.download}<span>导出 .xlsx</span></button>`
          : ""
      }
    `;
  } else {
    const canWriteSingleCloud = Boolean(
      activeSheet.sourceSpreadsheetId || lb.outputSheetUrl.trim(),
    );
    const singleRunLabel = lb.singlePausedProgress
      ? `继续断点断行 (${lb.singlePausedProgress.done}/${lb.singlePausedProgress.total})`
      : run
        ? "重新断行此表"
        : "开始断行此表";
    const singlePrimaryCls = !run ? "btn-primary" : "";
    stageDirectActionsHtml = isSingleSheetRunning
      ? `<button type="button" id="btn-stage-inline-pause" class="btn btn-compact">⏸ 暂停并存断点</button>`
      : `
        <button type="button" id="btn-stage-run-single" class="btn btn-compact ${singlePrimaryCls}" title="直接对当前载入的表格执行自动断行">${icons.play}<span>${esc(singleRunLabel)}</span></button>
        ${
          run && canWriteSingleCloud
            ? `<button type="button" id="btn-stage-sync-single" class="btn btn-compact btn-connected" title="写回 Google 表格新建 _已断行">${icons.cloudSync}<span>写回云端</span></button>`
            : ""
        }
        ${
          run
            ? `<button type="button" id="btn-stage-export-single" class="btn btn-compact" title="导出断行成品 Excel (.xlsx)">${icons.download}<span>导出 .xlsx</span></button>`
            : ""
        }
      `;
  }

  container.innerHTML = `
    <main class="inspector-stage" id="linebreak-inspector">
      ${noticeHtml}
      ${liveProgressHtml}
      ${pausedBannerHtml}
      <div class="inspector-header" style="flex-wrap:wrap;gap:0.45rem">
        <div style="display:flex;align-items:center;gap:0.4rem;min-inline-size:0;flex:1;flex-wrap:wrap">
          ${stageDirectActionsHtml}
          <div class="tablist-scroller" role="tablist" aria-label="断行结果筛选">
            <button type="button" role="tab" class="tab-btn" data-lb-filter="all" aria-selected="${lb.filter === "all"}">全部 (${countAll})</button>
            <button type="button" role="tab" class="tab-btn" data-lb-filter="changed" aria-selected="${lb.filter === "changed"}">已断行/分屏 (${countChanged})</button>
            <button type="button" role="tab" class="tab-btn" data-lb-filter="review" aria-selected="${lb.filter === "review"}">L列待核对 (${countReview})</button>
            <button type="button" role="tab" class="tab-btn" data-lb-filter="special" aria-selected="${lb.filter === "special"}">出处/免断 (${countSpecial})</button>
          </div>
        </div>
        <div class="lb-summary-strip">
          <span class="col-chip">${esc(spec.name)}</span>
          ${
            run
              ? `<span class="col-chip">总行 ${headerRows.length + run.totalOutputScreens}</span>
                 <span class="col-chip">同屏 @ ${run.sameScreenAtCount}</span>
                 <span class="col-chip">分屏插行 +${run.insertedScreenRowsCount}</span>
                 ${manualCount > 0 ? `<span class="col-chip col-chip-manual">人工微调 ${manualCount}</span>` : ""}`
              : `<span class="col-chip">${isCurrentPreviewBusy ? "断行处理中..." : "原样预览 · 待断行"}</span>`
          }
        </div>
      </div>

      <div class="inspector-toolbar">
        <div style="display:flex;align-items:center;gap:0.5rem;flex:1;min-inline-size:170px;max-inline-size:290px">
          <input
            type="search"
            id="inp-lb-search"
            class="text-input"
            placeholder="搜索 Line、Chinese 或 Target Language..."
            value="${esc(lb.searchQuery)}"
          />
        </div>
        <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap">
          <button
            type="button"
            id="btn-lb-col-popover"
            popovertarget="lb-col-vis-popover"
            class="btn btn-compact"
            title="隐藏不常看的列（如时间轴、角色、空白列）以便一屏核对字幕，不影响导出和写回"
          >
            ${icons.tableGrid}
            <span>显示/隐藏列 (${visibleOutCols.length}/${plan.totalOutCols})</span>
          </button>

          <div id="lb-col-vis-popover" popover="auto" class="col-vis-popover">
            <div class="col-vis-popover-head">
              <strong>视图列显示控制（仅影响预览，不改原表）</strong>
              <div class="col-vis-presets">
                <button type="button" id="btn-col-preset-focus" class="seg-option">精简核对视图</button>
                <button type="button" id="btn-col-preset-std" class="seg-option">标准列 (A~L)</button>
                ${
                  origHiddenColsList.length > 0
                    ? `<button type="button" id="btn-col-preset-all" class="seg-option">${lb.showHiddenCols ? "收起M~P备注" : "展开M~P备注"}</button>`
                    : ""
                }
              </div>
            </div>
            <div class="col-vis-grid">
              <label class="col-vis-check-item is-locked">
                <input type="checkbox" checked disabled />
                <span>A · Line（首列已冻结）</span>
              </label>
              ${colCheckboxesHtml}
              <label class="col-vis-check-item is-locked">
                <input type="checkbox" checked disabled />
                <span>${colIndexToLetters(plan.outTargetCol)} · Target Language（核心列）</span>
              </label>
            </div>
          </div>

          <button
            type="button"
            id="btn-lb-reset-widths"
            class="btn btn-compact"
            title="恢复模板默认列宽"
            ${hasCustomWidths ? "" : "hidden"}
          >重置列宽</button>

          <div class="segmented-group" role="group" aria-label="字号大小">
            <button type="button" class="seg-option" data-lb-font="sm" aria-pressed="${store.tableFontSize === "sm"}">紧凑</button>
            <button type="button" class="seg-option" data-lb-font="md" aria-pressed="${store.tableFontSize === "md"}">标准</button>
            <button type="button" class="seg-option" data-lb-font="lg" aria-pressed="${store.tableFontSize === "lg"}">放大</button>
          </div>
        </div>
      </div>

      <div tabindex="0" role="region" aria-labelledby="lb-table-caption" class="table-wrapper gs-sheet-wrapper">
        <table class="gs-sheet-table font-${store.tableFontSize}" style="inline-size:${totalTablePx}px">
          <caption id="lb-table-caption">${esc(activeSheet.sheetName)} 原模板预览表</caption>
          <colgroup>
            <col style="inline-size:46px" />
            ${colWidthsPx.map((px, visIdx) => `<col data-lb-vis-idx="${visIdx}" style="inline-size:${px}px" />`).join("")}
          </colgroup>
          <thead>
            <tr class="gs-col-letter-row">
              <th scope="col" class="gs-corner-th"></th>
              ${visibleOutCols
                .map((c, visIdx) => {
                  const letStr = colIndexToLetters(c);
                  const stickyFirstCls = visIdx === 0 ? "gs-sticky-col-first" : "";
                  const canHide = !isLockedVisibleCol(c);
                  return `<th scope="col" class="gs-col-letter-th ${stickyFirstCls}">
                    <span>${letStr}${visIdx === 0 ? " · 冻结" : ""}</span>
                    ${canHide ? `<button type="button" class="gs-col-hide-btn" data-quick-hide-col="${letStr}" aria-label="隐藏 ${letStr} 列" title="隐藏 ${letStr} 列（可在上方『显示/隐藏列』恢复）">×</button>` : ""}
                    <span class="col-resizer" data-lb-resize-col="${letStr}" data-lb-vis-idx="${visIdx}" title="按住左右拖动调整 ${letStr} 列宽度"></span>
                  </th>`;
                })
                .join("")}
            </tr>
            ${frozenHeaderTrs.join("")}
          </thead>
          <tbody>
            ${initialTbodyHtml}
          </tbody>
        </table>
      </div>
      ${renderLiveLogDockHtml()}
    </main>
  `;

  // Restore table scroll position synchronously so clicking +分屏 / ↑合屏 or editing @ never jumps to top!
  if (shouldRestoreScroll) {
    const nextWrap = container.querySelector<HTMLElement>(".table-wrapper");
    if (nextWrap) {
      nextWrap.scrollTop = prevScrollTop;
      nextWrap.scrollLeft = prevScrollLeft;
    }
  }

  // Position Popover cleanly anchored to trigger button (explicit anchor + source + rect safety net)
  const popBtn = container.querySelector<HTMLButtonElement>("#btn-lb-col-popover");
  const popEl = container.querySelector<HTMLElement>("#lb-col-vis-popover");
  if (popBtn && popEl) {
    const placePopoverByRect = () => {
      const t = popBtn.getBoundingClientRect();
      const m = popEl.getBoundingClientRect();
      const w = m.width || 340;
      const h = m.height || 260;
      const below = t.bottom + h + 8 <= window.innerHeight;
      popEl.style.position = "fixed";
      popEl.style.inset = "auto";
      popEl.style.margin = "0";
      popEl.style.top = `${Math.max(8, below ? t.bottom + 4 : t.top - h - 4)}px`;
      popEl.style.left = `${Math.max(8, Math.min(t.right - w, window.innerWidth - w - 8))}px`;
    };

    popEl.addEventListener("toggle", (ev) => {
      const te = ev as ToggleEvent;
      if (te.newState !== "open") return;
      const hasNativeExplicitAnchor =
        CSS.supports("position-area", "block-end") &&
        CSS.supports("anchor-name", "--lb-col-vis-anchor");
      if (!hasNativeExplicitAnchor) {
        placePopoverByRect();
        return;
      }
      // Safety net in case programmatic reopen in older Chromium builds lost anchor resolution
      const rect = popEl.getBoundingClientRect();
      const btnRect = popBtn.getBoundingClientRect();
      if (rect.top <= 6 && rect.left <= 6 && btnRect.left > 40) {
        placePopoverByRect();
      }
    });

    if (wasPopoverOpen && typeof popEl.showPopover === "function") {
      try {
        (popEl as HTMLElement & { showPopover: (opts?: { source?: HTMLElement }) => void }).showPopover({
          source: popBtn,
        });
      } catch {
        try {
          popEl.showPopover();
        } catch {
          // ignore if detached
        }
      }
    }
  }

  // Column visibility preset & checkbox handlers
  container.querySelector("#btn-col-preset-focus")?.addEventListener("click", () => {
    // Hide In Time, Out Time, Character, and blank K so Line + Chinese + English + Target + H/I/J + L fit comfortably!
    const toHide = new Set<string>();
    for (let c = 0; c < plan.totalOutCols; c += 1) {
      if (isLockedVisibleCol(c) || plan.colHidden[c]) continue;
      const srcCol = plan.outToSrcCol[c];
      if (
        srcCol === colMap.inTimeCol ||
        srcCol === colMap.outTimeCol ||
        srcCol === colMap.characterCol ||
        (srcCol < 0 && c !== plan.outReviewCol && !formulaPosMap.has(c)) ||
        (srcCol >= 0 && !(mainHeaderRow[srcCol] ?? "").trim() && !formulaPosMap.has(c))
      ) {
        toHide.add(colIndexToLetters(c));
      }
    }
    lb.userHiddenCols = [...toHide];
    lb.showHiddenCols = false;
    saveLineBreakColPrefs();
    notifyStateChanged();
  });

  container.querySelector("#btn-col-preset-std")?.addEventListener("click", () => {
    lb.userHiddenCols = [];
    lb.showHiddenCols = false;
    saveLineBreakColPrefs();
    notifyStateChanged();
  });

  container.querySelector("#btn-col-preset-all")?.addEventListener("click", () => {
    lb.showHiddenCols = !lb.showHiddenCols;
    saveLineBreakColPrefs();
    notifyStateChanged();
  });

  container.querySelectorAll<HTMLInputElement>("[data-toggle-col-let]").forEach((chk) => {
    chk.addEventListener("change", () => {
      const colLet = chk.dataset.toggleColLet!;
      const next = new Set(lb.userHiddenCols);
      if (chk.checked) next.delete(colLet);
      else next.add(colLet);
      lb.userHiddenCols = [...next];
      saveLineBreakColPrefs();
      notifyStateChanged();
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-quick-hide-col]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const colLet = btn.dataset.quickHideCol!;
      if (!lb.userHiddenCols.includes(colLet)) {
        lb.userHiddenCols = [...lb.userHiddenCols, colLet];
        saveLineBreakColPrefs();
        notifyStateChanged();
      }
    });
  });

  container.querySelector("#btn-lb-reset-widths")?.addEventListener("click", () => {
    lb.customColWidths = {};
    saveLineBreakColPrefs();
    notifyStateChanged();
  });

  // Drag-to-resize column handles (60fps live DOM width update + persist on pointerup)
  container.querySelectorAll<HTMLElement>("[data-lb-resize-col]").forEach((handle) => {
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const colLet = handle.dataset.lbResizeCol!;
      const visIdx = Number(handle.dataset.lbVisIdx);
      const startX = e.clientX;
      const startW = colWidthsPx[visIdx] ?? 100;
      const colEl = container.querySelector<HTMLElement>(`col[data-lb-vis-idx="${visIdx}"]`);
      const tableEl = container.querySelector<HTMLElement>(".gs-sheet-table");
      handle.classList.add("is-dragging");

      const onMove = (ev: PointerEvent) => {
        const nextW = Math.max(42, Math.min(820, Math.round(startW + (ev.clientX - startX))));
        colWidthsPx[visIdx] = nextW;
        lb.customColWidths[colLet] = nextW;
        if (colEl) colEl.style.inlineSize = `${nextW}px`;
        if (tableEl) {
          tableEl.style.inlineSize = `${46 + colWidthsPx.reduce((a, b) => a + b, 0)}px`;
        }
      };

      const onUp = () => {
        handle.classList.remove("is-dragging");
        saveLineBreakColPrefs();
        const resetBtn = container.querySelector<HTMLButtonElement>("#btn-lb-reset-widths");
        if (resetBtn) resetBtn.hidden = Object.keys(lb.customColWidths).length === 0;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  });

  container
    .querySelector("#btn-dismiss-lb-notice")
    ?.addEventListener("click", () => {
      store.notice = null;
      notifyStateChanged();
    });

  container.querySelector("#btn-back-to-batch-queue")?.addEventListener("click", () => {
    store.lineBreak.batchInspectingItemId = null;
    notifyStateChanged();
  });

  container.querySelector("#btn-run-inspecting-batch")?.addEventListener("click", () => {
    const id = store.lineBreak.batchInspectingItemId;
    if (id) actions.onRunInspectingBatchItem?.(id);
  });

  container.querySelector("#btn-write-inspecting-batch")?.addEventListener("click", () => {
    const id = store.lineBreak.batchInspectingItemId;
    if (id) actions.onWriteInspectingBatchItem?.(id);
  });

  container.querySelector("#btn-export-inspecting-batch")?.addEventListener("click", () => {
    const id = store.lineBreak.batchInspectingItemId;
    if (id) actions.onExportInspectingBatchXlsx?.(id);
  });

  container.querySelector("#btn-stage-run-single")?.addEventListener("click", () => {
    actions.onRunSingle?.();
  });

  container.querySelector("#btn-stage-sync-single")?.addEventListener("click", () => {
    actions.onSyncSingleGoogleSheet?.();
  });

  container.querySelector("#btn-stage-export-single")?.addEventListener("click", () => {
    actions.onExportSingleXlsx?.();
  });

  container.querySelector("#btn-stage-pause-run")?.addEventListener("click", () => {
    actions.onPauseRun?.();
  });

  container.querySelector("#btn-stage-inline-pause")?.addEventListener("click", () => {
    actions.onPauseRun?.();
  });

  bindLiveLogDockEvents(container);

  container.querySelector("#btn-single-open-keys")?.addEventListener("click", () => {
    actions.onOpenGeminiSettings?.();
  });

  container.querySelector("#btn-single-resume-now")?.addEventListener("click", () => {
    actions.onResumeSingle?.();
  });

  const tableWrapperEl = container.querySelector<HTMLElement>(".table-wrapper");
  const sheetTableEl = container.querySelector<HTMLElement>(".gs-sheet-table");
  const tbodyEl = sheetTableEl?.querySelector<HTMLElement>("tbody") ?? null;

  const refreshHeaderCountersInPlace = () => {
    const activeRun = store.lineBreak.run;
    if (!activeRun) return;
    const nextChanged = activeRun.results.filter((r) => matchesFilter(r, "changed")).length;
    const nextReview = activeRun.results.filter((r) => matchesFilter(r, "review")).length;
    const nextSpecial = activeRun.results.filter((r) => matchesFilter(r, "special")).length;
    const nextManual = activeRun.results.filter((r) => r.manuallyEdited).length;

    const btnChanged = container.querySelector<HTMLElement>('[data-lb-filter="changed"]');
    const btnReview = container.querySelector<HTMLElement>('[data-lb-filter="review"]');
    const btnSpecial = container.querySelector<HTMLElement>('[data-lb-filter="special"]');
    if (btnChanged) btnChanged.textContent = `已断行/分屏 (${nextChanged})`;
    if (btnReview) btnReview.textContent = `L列待核对 (${nextReview})`;
    if (btnSpecial) btnSpecial.textContent = `出处/免断 (${nextSpecial})`;

    const strip = container.querySelector<HTMLElement>(".lb-summary-strip");
    if (strip) {
      strip.innerHTML = `
        <span class="col-chip">${esc(spec.name)}</span>
        <span class="col-chip">总行 ${headerRows.length + activeRun.totalOutputScreens}</span>
        <span class="col-chip">同屏 @ ${activeRun.sameScreenAtCount}</span>
        <span class="col-chip">分屏插行 +${activeRun.insertedScreenRowsCount}</span>
        ${nextManual > 0 ? `<span class="col-chip col-chip-manual">人工微调 ${nextManual}</span>` : ""}
      `;
    }
  };

  container.querySelectorAll<HTMLButtonElement>("[data-lb-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextFilter = btn.dataset.lbFilter as LineBreakRowFilter;
      if (store.lineBreak.filter === nextFilter) return;
      store.lineBreak.filter = nextFilter;
      container.querySelectorAll<HTMLButtonElement>("[data-lb-filter]").forEach((b) => {
        b.setAttribute("aria-selected", String(b.dataset.lbFilter === nextFilter));
      });
      if (tbodyEl) {
        tbodyEl.innerHTML = buildDataTbodyHtml(store.lineBreak.searchQuery, nextFilter);
        if (tableWrapperEl) tableWrapperEl.scrollTop = 0;
      } else {
        notifyStateChanged();
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-lb-font]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextFont = btn.dataset.lbFont as TableFontSize;
      if (store.tableFontSize === nextFont) return;
      store.tableFontSize = nextFont;
      schedulePersistWorkbenchPrefs();
      container.querySelectorAll<HTMLButtonElement>("[data-lb-font]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b.dataset.lbFont === nextFont));
      });
      if (sheetTableEl) {
        sheetTableEl.classList.remove("font-sm", "font-md", "font-lg");
        sheetTableEl.classList.add(`font-${nextFont}`);
      } else {
        notifyStateChanged();
      }
    });
  });

  const searchInp = container.querySelector<HTMLInputElement>("#inp-lb-search");
  let isSearchComposing = false;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  const applySearchFilterNow = () => {
    if (!searchInp) return;
    store.lineBreak.searchQuery = searchInp.value;
    if (tbodyEl) {
      tbodyEl.innerHTML = buildDataTbodyHtml(store.lineBreak.searchQuery, store.lineBreak.filter);
      if (tableWrapperEl) tableWrapperEl.scrollTop = 0;
    }
  };

  searchInp?.addEventListener("compositionstart", () => {
    isSearchComposing = true;
  });
  searchInp?.addEventListener("compositionend", () => {
    isSearchComposing = false;
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(applySearchFilterNow, 60);
  });
  searchInp?.addEventListener("input", () => {
    if (isSearchComposing) return;
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(applySearchFilterNow, 100);
  });

  // Single delegated focusout listener for all editable subtitle cells (replaces 1,500+ individual blur listeners & patches DOM in place!)
  tbodyEl?.addEventListener("focusout", (e) => {
    const cell = (e.target as HTMLElement | null)?.closest<HTMLElement>(".lb-subtitle-edit");
    if (!cell) return;
    const rIdx = parseInt(cell.dataset.srcRow ?? "-1", 10);
    const sIdx = parseInt(cell.dataset.screenIdx ?? "0", 10);
    if (rIdx < 0) return;

    const nextVal = cell.textContent ?? "";
    const existing = store.lineBreak.run?.results[rIdx]?.screens[sIdx]?.text ?? "";
    if (nextVal.trim() === existing.trim()) return;

    actions.onEditScreenText(rIdx, sIdx, nextVal, true);

    const updatedRun = store.lineBreak.run;
    const updatedRow = updatedRun?.results[rIdx];
    const updatedSc = updatedRow?.screens[sIdx];
    if (!updatedRun || !updatedRow || !updatedSc) return;

    refreshHeaderCountersInPlace();

    // If an active non-"all" filter now excludes this row, refresh tbody cleanly
    if (store.lineBreak.filter !== "all" && !matchesFilter(updatedRow, store.lineBreak.filter)) {
      tbodyEl.innerHTML = buildDataTbodyHtml(store.lineBreak.searchQuery, store.lineBreak.filter);
      return;
    }

    // Patch edited cell @ highlight & manual edit class in place without touching sibling rows or newly focused cell!
    cell.innerHTML = renderSubtitleWithHighlightedAt(updatedSc.text);
    const parentTd = cell.closest<HTMLElement>("td.gs-target-td");
    parentTd?.classList.add("gs-cell-manual-edited");

    // Patch H/I/J formula cells in the edited <tr>
    const currentTr = cell.closest<HTMLElement>("tr");
    if (currentTr && formulaCols) {
      const fDisplays = evalFormulaDisplay(updatedSc.text, spec.singleMax, spec.doubleMax);
      currentTr.querySelectorAll<HTMLElement>("td[data-formula-pos]").forEach((fTd) => {
        const pos = Number(fTd.dataset.formulaPos);
        const fd = fDisplays[pos];
        if (!fd) return;
        fTd.textContent = fd.val;
        if (fd.cfBg) {
          fTd.style.backgroundColor = fd.cfBg;
          fTd.style.color = "#101822";
          fTd.classList.add("gs-has-fill");
        } else {
          fTd.style.backgroundColor = "";
          fTd.style.color = "";
          fTd.classList.remove("gs-has-fill");
        }
      });
    }

    // Remove previous latest-manual highlight and highlight all screen rows of rIdx
    tbodyEl.querySelectorAll<HTMLElement>("tr.gs-row-manual-latest").forEach((tr) => {
      tr.classList.remove("gs-row-manual-latest");
    });
    tbodyEl.querySelectorAll<HTMLElement>(`tr[data-row-src="${rIdx}"]`).forEach((tr) => {
      tr.classList.add("gs-row-manual", "gs-row-manual-latest");
      tr.querySelector<HTMLElement>("td.gs-target-td")?.classList.add("gs-cell-manual-edited");
    });

    // Patch L review note cell & Col A "人工" badge on screen 0 row of rIdx
    const headTr = tbodyEl.querySelector<HTMLElement>(`tr[data-row-src="${rIdx}"][data-row-sc="0"]`);
    if (headTr) {
      const revTd = headTr.querySelector<HTMLElement>('td[data-review-cell="1"]');
      if (revTd) {
        const srcRowObj = allRows[rIdx];
        const noteVal = updatedRow.reviewNote ?? "";
        const innerPre = revTd.querySelector<HTMLElement>(".cell-pre");
        if (innerPre) innerPre.textContent = noteVal;
        else revTd.textContent = noteVal;
        if (!srcRowObj?.isGreenHighlight) {
          revTd.style.color = noteVal ? "#b42318" : "";
          revTd.style.fontWeight = noteVal ? "500" : "";
        }
      }
      const firstColTd = headTr.querySelector<HTMLElement>("td.gs-sticky-col-first");
      if (firstColTd && !firstColTd.querySelector(".lb-manual-badge")) {
        const groupHead = firstColTd.querySelector<HTMLElement>(".lb-line-group-head");
        if (groupHead) {
          groupHead.insertAdjacentHTML(
            "beforeend",
            `<span class="lb-manual-badge" title="人工手动调整过断行或分屏">人工</span>`,
          );
        } else {
          const lineTxt = firstColTd.textContent?.trim() ?? "";
          firstColTd.innerHTML = `<div class="lb-line-group-head"><span class="lb-line-num">${esc(lineTxt)}</span><span class="lb-manual-badge" title="人工手动调整过断行或分屏">人工</span></div>`;
        }
      }
    }
  });

  // Single delegated click listener for +分屏 and ↑合屏 micro buttons (replaces 1,500+ individual click listeners!)
  tbodyEl?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
      "button[data-split-row], button[data-merge-row]",
    );
    if (!btn) return;
    if (btn.dataset.splitRow !== undefined) {
      const rIdx = parseInt(btn.dataset.splitRow, 10);
      const sIdx = parseInt(btn.dataset.splitSc ?? "0", 10);
      if (rIdx >= 0) actions.onSplitScreen(rIdx, sIdx);
      return;
    }
    if (btn.dataset.mergeRow !== undefined) {
      const rIdx = parseInt(btn.dataset.mergeRow, 10);
      const sIdx = parseInt(btn.dataset.mergeSc ?? "0", 10);
      if (rIdx >= 0) actions.onMergeScreen(rIdx, sIdx);
    }
  });
}
