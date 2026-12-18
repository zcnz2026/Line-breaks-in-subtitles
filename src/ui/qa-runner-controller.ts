import type { GeminiPoolClient } from "../ai/gemini-client";
import { runWithConcurrency } from "../linebreak/batch-master";
import {
  inspectGoogleSpreadsheetTabs,
  loadSubtitleWorkbookFromGoogleUrl,
} from "../linebreak/google-sheet-io";
import { detectLanguageSpecFromText, resolveLineBreakSpec } from "../linebreak/presets";
import type { ImportedSubtitleSheet } from "../linebreak/types";
import {
  parseCsvToSubtitleWorkbook,
  parseXlsxToSubtitleWorkbook,
} from "../linebreak/xlsx-reader";
import { hostBridge } from "../platform/bridge";
import { diagLog } from "../platform/diag-log";
import { writeQaResultToGoogleSheet } from "../qa/google-sheet-qa-writer";
import {
  loadQaBatchItemsFromGoogleMaster,
  loadQaBatchItemsFromLocalXlsx,
} from "../qa/qa-batch-master";
import {
  assessSubtitleLineBreakReadiness,
  isLikelyLineBrokenTabTitle,
  pickBestQaTabId,
} from "../qa/readiness";
import { runSubtitleQaAudit } from "../qa/qa-runner";
import { getPinyinStrategyForLang } from "../qa/transliterator";
import type { QaBatchItem } from "../qa/types";
import { buildQaReportXlsxBytes } from "../qa/xlsx-qa-writer";
import { buildRequiredGeminiClient } from "./linebreak-batch-runner";
import { promptSingleSheetSelection } from "./linebreak-sheet-picker-dialog";
import { notifyProgressChanged, notifyStateChanged, type QaBusyKind, store } from "./state";

function setQaBusy(kind: QaBusyKind, percent = 0, text = ""): void {
  store.qa.busyKind = kind;
  store.busy = kind !== "idle";
  store.progressPercent = kind === "idle" ? 0 : percent;
  store.progressText = kind === "idle" ? "" : text;
}

let qaAbortRequested = false;
let qaAbortController: AbortController | null = null;

export function pauseActiveQaRun(): void {
  qaAbortRequested = true;
  if (qaAbortController && !qaAbortController.signal.aborted) {
    qaAbortController.abort();
  }
  store.progressText = "正在立即停止当前检查任务...";
  notifyStateChanged();
}

function triggerXlsxDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function detectWorkbookLangCode(
  wbName: string,
  sheetName: string,
  targetHeader: string,
): string | null {
  return (
    detectLanguageSpecFromText(targetHeader)?.code ??
    detectLanguageSpecFromText(sheetName)?.code ??
    detectLanguageSpecFromText(wbName)?.code ??
    null
  );
}

export function getActiveQaSheet(): ImportedSubtitleSheet | null {
  if (store.qa.mode === "batch" && store.qa.batchInspectingItemId) {
    const item = store.qa.batchItems.find((i) => i.id === store.qa.batchInspectingItemId);
    return item?.workbookSheet ?? null;
  }
  const wb = store.qa.workbook;
  if (!wb) return null;
  return wb.sheets[wb.activeSheetName] ?? null;
}

export function getActiveOriginalSheet(): ImportedSubtitleSheet | null {
  const wb = store.qa.originalWorkbook;
  if (!wb) return null;
  return wb.sheets[wb.activeSheetName] ?? null;
}

export async function importQaFromGoogleUrl(): Promise<boolean> {
  const rawUrl = store.qa.sourceSheetUrl.trim();
  if (!rawUrl) {
    store.notice = { type: "error", message: "请先粘贴待检查的 Google 字幕表格链接。" };
    notifyStateChanged();
    return false;
  }

  setQaBusy("loading", 15, "正在读取待检查 Google 表格...");
  store.notice = null;
  notifyStateChanged();

  let explicitSheetId: number | undefined;
  try {
    const info = await inspectGoogleSpreadsheetTabs(rawUrl, () => hostBridge.getValidAccessToken());
    const visibleTabs = info.tabs.filter((t) => !t.hidden);
    const selectableTabs = visibleTabs.length > 0 ? visibleTabs : info.tabs;
    if (selectableTabs.length > 1) {
      const preferredId = pickBestQaTabId(selectableTabs, info.urlGid) ?? info.urlGid;
      setQaBusy("idle");
      notifyStateChanged();
      const picked = await promptSingleSheetSelection(
        info.spreadsheetTitle,
        selectableTabs,
        preferredId,
      );
      if (picked === null) return false;
      explicitSheetId = picked;
      setQaBusy("loading", 35, "正在载入所选工作表内容...");
      notifyStateChanged();
    }

    const wb = await loadSubtitleWorkbookFromGoogleUrl(rawUrl, {
      getAccessToken: () => hostBridge.getValidAccessToken(),
      fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
      explicitSheetId,
    });
    const sheet = wb.sheets[wb.activeSheetName];
    const hdr = sheet?.headerRows[sheet.headerRows.length - 1]?.[sheet.columnMap.targetCol] ?? "";
    const detected = detectWorkbookLangCode(wb.fileName, wb.activeSheetName, hdr);

    store.qa.workbook = wb;
    store.qa.report = null;
    store.qa.lastWrittenUrl = "";
    if (detected) store.qa.langCode = detected;

    const activeSpec = resolveLineBreakSpec(store.qa.langCode);
    const readiness = sheet ? assessSubtitleLineBreakReadiness(sheet, activeSpec) : null;
    store.notice = readiness?.isLikelyUnbroken
      ? {
          type: "error",
          message: `已载入「${wb.fileName} · ${wb.activeSheetName}」，但${readiness.summary}！请确认是否选错了未断行原稿工作表。`,
        }
      : {
          type: "info",
          message: `已载入待检稿「${wb.fileName} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行${readiness ? ` · ${readiness.atRowCount} 处 @` : ""}），已在右侧展示原样预览，点击「开始检查」即可体检。`,
        };
    diagLog.info("字幕检查", `已载入 Google 表格「${wb.fileName} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行）`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `载入待检表格失败：${msg}` };
    diagLog.error("QA", "Import Google Sheet failed", msg);
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function importQaLocalFile(file: File): Promise<boolean> {
  setQaBusy("loading", 20, `正在解析本地文件 ${file.name}...`);
  store.notice = null;
  notifyStateChanged();

  try {
    const isCsv = /\.(?:csv|tsv)$/i.test(file.name);
    const wb = isCsv
      ? parseCsvToSubtitleWorkbook(await file.text(), file.name)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(await file.arrayBuffer()), file.name);

    if (wb.sheetNames.length > 1 && !isLikelyLineBrokenTabTitle(wb.activeSheetName)) {
      const brokenName =
        wb.sheetNames.find((n) => /(?:_已断行|断行后|断行稿)/i.test(n) && !/_已检查(?:_\d+)?$/i.test(n)) ??
        wb.sheetNames.find((n) => /(?:成品|终稿)/i.test(n) && !/_已检查(?:_\d+)?$/i.test(n));
      if (brokenName) wb.activeSheetName = brokenName;
    }

    const sheet = wb.sheets[wb.activeSheetName];
    const hdr = sheet?.headerRows[sheet.headerRows.length - 1]?.[sheet.columnMap.targetCol] ?? "";
    const detected = detectWorkbookLangCode(wb.fileName, wb.activeSheetName, hdr);

    store.qa.workbook = wb;
    store.qa.report = null;
    store.qa.lastWrittenUrl = "";
    if (detected) store.qa.langCode = detected;

    const activeSpec = resolveLineBreakSpec(store.qa.langCode);
    const readiness = sheet ? assessSubtitleLineBreakReadiness(sheet, activeSpec) : null;
    store.notice = readiness?.isLikelyUnbroken
      ? {
          type: "error",
          message: `已导入「${file.name} · ${wb.activeSheetName}」，但${readiness.summary}！请在左侧切换已断行工作表后再检查。`,
        }
      : {
          type: "info",
          message: `已导入本地待检稿「${file.name} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行${readiness ? ` · ${readiness.atRowCount} 处 @` : ""}），右侧已展示表格预览。`,
        };
    diagLog.info("字幕检查", `已导入本地稿件「${file.name} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行）`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `解析文件失败：${msg}` };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function importQaOriginalFromGoogleUrl(): Promise<boolean> {
  const rawUrl = store.qa.originalSheetUrl.trim();
  if (!rawUrl) {
    store.notice = { type: "error", message: "请先粘贴原底稿（断行前原稿）Google 表格链接。" };
    notifyStateChanged();
    return false;
  }
  setQaBusy("loading", 20, "正在载入原底稿用于防删字/串位比对...");
  notifyStateChanged();

  try {
    const wb = await loadSubtitleWorkbookFromGoogleUrl(rawUrl, {
      getAccessToken: () => hostBridge.getValidAccessToken(),
      fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
    });
    store.qa.originalWorkbook = wb;
    store.notice = {
      type: "info",
      message: `已绑定原底稿「${wb.fileName} · ${wb.activeSheetName}」，检查时将自动比对漏字与串位。`,
    };
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `载入原底稿失败：${msg}` };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function importQaOriginalLocalFile(file: File): Promise<boolean> {
  setQaBusy("loading", 20, `正在解析原底稿 ${file.name}...`);
  notifyStateChanged();
  try {
    const isCsv = /\.(?:csv|tsv)$/i.test(file.name);
    const wb = isCsv
      ? parseCsvToSubtitleWorkbook(await file.text(), file.name)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(await file.arrayBuffer()), file.name);
    store.qa.originalWorkbook = wb;
    store.notice = {
      type: "info",
      message: `已绑定本地原底稿「${file.name} · ${wb.activeSheetName}」。`,
    };
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析原底稿失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export function clearQaOriginalWorkbook(): void {
  store.qa.originalWorkbook = null;
  store.qa.originalSheetUrl = "";
  notifyStateChanged();
}

export function switchQaSheet(sheetName: string): void {
  if (!store.qa.workbook || !store.qa.workbook.sheets[sheetName]) return;
  store.qa.workbook.activeSheetName = sheetName;
  store.qa.report = null;
  store.qa.lastWrittenUrl = "";
  notifyStateChanged();
}

export function sendCurrentLineBreakWorkbookToQa(): void {
  const lbWb = store.lineBreak.workbook;
  if (!lbWb) {
    store.notice = { type: "error", message: "断行区尚未导入任何稿件。" };
    notifyStateChanged();
    return;
  }
  store.qa.workbook = lbWb;
  store.qa.langCode = store.lineBreak.langCode;
  store.qa.sourceSheetUrl = store.lineBreak.sourceSheetUrl;
  store.qa.report = null;
  store.qa.lastWrittenUrl = "";
  store.activeSection = "qa";
  store.qa.mode = "single";
  store.notice = {
    type: "info",
    message: `已将断行区稿件「${lbWb.fileName}」载入字幕检查区。`,
  };
  notifyStateChanged();
}

async function resolveOptionalGeminiClientForQa(
  langCode: string,
): Promise<GeminiPoolClient | null> {
  const opts = store.qa.options;
  const needsAiPinyin = opts.generatePinyinCol && getPinyinStrategyForLang(langCode) === "ai";
  const needsAnyAi =
    opts.runAiPart1LineBreak ||
    opts.runAiPart2Translation ||
    opts.useAiForIntegrityDisambiguation ||
    needsAiPinyin;

  if (!needsAnyAi) return null;
  try {
    const res = await buildRequiredGeminiClient();
    return res.client ?? null;
  } catch {
    return null;
  }
}

export async function executeSubtitleQaCheck(): Promise<boolean> {
  // When triggered from inside a batch item's preview view, run and persist against that batch item!
  if (store.qa.mode === "batch" && store.qa.batchInspectingItemId) {
    await executeQaBatchQueue({ singleItemId: store.qa.batchInspectingItemId });
    return true;
  }
  const sheet = getActiveQaSheet();
  if (!sheet) {
    store.notice = { type: "error", message: "请先导入待检查的字幕表格（Google 链接或本地 .xlsx/.csv）。" };
    notifyStateChanged();
    return false;
  }

  const spec = resolveLineBreakSpec(store.qa.langCode);
  const readiness = assessSubtitleLineBreakReadiness(sheet, spec);
  if (readiness.isLikelyUnbroken && typeof window !== "undefined" && typeof window.confirm === "function") {
    const otherBrokenTabs = (store.qa.workbook?.sheetNames ?? []).filter(
      (n) => n !== sheet.sheetName && isLikelyLineBrokenTabTitle(n),
    );
    const hint =
      otherBrokenTabs.length > 0
        ? `\n\n检测到同文件内有已断行工作表：${otherBrokenTabs.join("、")}，建议先切换后再检查。`
        : "";
    const ok = window.confirm(
      `⚠️ 工作表「${sheet.sheetName}」${readiness.summary}，直接检查会产生大量无效报错并浪费 AI 配额。${hint}\n\n确定仍要强行检查此未断行工作表吗？`,
    );
    if (!ok) {
      store.notice = {
        type: "error",
        message: `已取消检查：工作表「${sheet.sheetName}」${readiness.summary}，请先切换已断行工作表。`,
      };
      notifyStateChanged();
      return false;
    }
  }

  qaAbortRequested = false;
  qaAbortController = new AbortController();
  const activeSignal = qaAbortController.signal;
  setQaBusy("checking", 4, "准备执行字幕全项检查...");
  store.notice = null;
  notifyStateChanged();

  try {
    const geminiClient = await resolveOptionalGeminiClientForQa(spec.code);
    const origSheet = getActiveOriginalSheet();

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: spec,
      options: store.qa.options,
      originalSheet: origSheet,
      geminiClient,
      onProgress: (percent, message) => {
        store.progressPercent = percent;
        store.progressText = message;
        notifyProgressChanged();
      },
      shouldStop: () => qaAbortRequested,
      signal: activeSignal,
    });

    store.qa.report = report;
    store.qa.filter = "all";
    store.qa.lastWrittenUrl = "";
    const aiInterrupted = report.issues.find((i) => i.id === "ai_pool_interrupted");
    store.notice = qaAbortRequested
      ? {
          type: "info",
          message: `已按人工指令停止检查，已保留已完成结果（错误 ${report.stats.errorCount} / 警告 ${report.stats.warnCount} / 可一键修复 ${report.stats.fixableCount}）。`,
        }
      : aiInterrupted
        ? {
            type: "error",
            message: `规则检查已完成（错误 ${report.stats.errorCount} / 警告 ${report.stats.warnCount} / 可一键修复 ${report.stats.fixableCount}），但 AI 审核因密钥配额耗尽中止：${aiInterrupted.detail}`,
          }
        : {
            type: "info",
            message: `检查完成：错误 ${report.stats.errorCount} 处、警告 ${report.stats.warnCount} 处、提示 ${report.stats.infoCount} 条（其中 ${report.stats.fixableCount} 处支持一键修复）。`,
          };
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `检查过程出错：${msg}` };
    diagLog.error("QA", "executeSubtitleQaCheck failed", msg);
    return false;
  } finally {
    qaAbortController = null;
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export function toggleQaIssueFix(issueId: string): void {
  const report = store.qa.report;
  if (!report) return;
  const iss = report.issues.find((i) => i.id === issueId);
  if (!iss || !iss.fixKind) return;
  iss.acceptedFix = !iss.acceptedFix;
  notifyStateChanged();
}

export function setAllSafeQaFixes(accept: boolean): void {
  const report = store.qa.report;
  if (!report) return;
  for (const iss of report.issues) {
    if (!iss.fixKind) continue;
    // When accepting all safe fixes, avoid auto-accepting AI/graphic-space fixes unless user checks them
    if (accept) {
      if (iss.module !== "ai") {
        iss.acceptedFix = true;
      }
    } else {
      iss.acceptedFix = false;
    }
  }
  notifyStateChanged();
}

export async function syncQaToGoogleSheet(): Promise<boolean> {
  if (store.qa.mode === "batch" && store.qa.batchInspectingItemId) {
    await writeQaBatchItemToGoogleSheet(store.qa.batchInspectingItemId);
    return true;
  }
  const sheet = getActiveQaSheet();
  const report = store.qa.report;
  if (!sheet || !report) {
    store.notice = { type: "error", message: "请先完成字幕检查后再写回 Google 副本子表。" };
    notifyStateChanged();
    return false;
  }

  setQaBusy("writing", 30, `正在克隆新建副本子表「${sheet.sheetName}_已检查」...`);
  store.notice = null;
  notifyStateChanged();

  try {
    const res = await writeQaResultToGoogleSheet(
      store.qa.outputSheetUrl,
      sheet,
      report,
      () => hostBridge.getValidAccessToken(),
      true,
    );
    store.qa.lastWrittenUrl = res.sheetUrl;
    store.notice = {
      type: "info",
      message: `已新建副本子表「${res.sheetTitle}」（应用修复 ${res.appliedFixCount} 项，删除空白行 ${res.deletedEmptyRows} 行），原表毫发无损。`,
    };
    diagLog.info(
      "副本写回",
      `已写回 Google 副本子表「${res.sheetTitle}」（应用修复 ${res.appliedFixCount} 项，删空行 ${res.deletedEmptyRows} 行）`,
    );
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `写回 Google 副本失败：${msg}` };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export function exportQaXlsx(): void {
  const sheet = getActiveQaSheet();
  const report = store.qa.report;
  if (!sheet || !report) {
    store.notice = { type: "error", message: "请先运行字幕检查后再导出 Excel。" };
    notifyStateChanged();
    return;
  }
  const bytes = buildQaReportXlsxBytes(sheet, report);
  const batchItem =
    store.qa.mode === "batch" && store.qa.batchInspectingItemId
      ? store.qa.batchItems.find((i) => i.id === store.qa.batchInspectingItemId)
      : undefined;
  const base = (batchItem?.label || store.qa.workbook?.fileName || sheet.sheetName || "字幕检查")
    .replace(/\.(?:xlsx|csv|tsv)$/i, "");
  triggerXlsxDownload(bytes, `${base}_已检查.xlsx`);
  diagLog.info("导出 Excel", `已导出本地文件「${base}_已检查.xlsx」`);
  store.notice = {
    type: "info",
    message: `已导出「${base}_已检查.xlsx」（含「_已检查」副本表与「检查报告汇总」双工作表）。`,
  };
  notifyStateChanged();
}

// --- Batch Master Sheet QA (B col 原底稿 <-> C col 断行稿) ---

async function hydrateBatchItemTabsMetadata(items: QaBatchItem[]): Promise<void> {
  if (items.length === 0) return;
  let done = 0;
  await runWithConcurrency(items, 4, async (item) => {
    try {
      const info = await inspectGoogleSpreadsheetTabs(item.subtitleUrl, () =>
        hostBridge.getValidAccessToken(),
      );
      const visible = info.tabs.filter((t) => !t.hidden);
      const tabList = (visible.length > 0 ? visible : info.tabs).map((t) => ({
        sheetId: t.sheetId,
        title: t.title,
      }));
      if (tabList.length > 0) {
        item.availableTabs = tabList;
        const bestId = pickBestQaTabId(tabList, info.urlGid);
        const bestTab = tabList.find((t) => t.sheetId === bestId) ?? tabList[0];
        if (bestTab) {
          item.selectedSheetId = bestTab.sheetId;
          item.selectedSheetTitle = bestTab.title;
        }
      }
      if (!item.langDetected) {
        const detected =
          detectLanguageSpecFromText(item.selectedSheetTitle || "") ??
          detectLanguageSpecFromText(info.spreadsheetTitle);
        if (detected) {
          item.langCode = detected.code;
          item.langDetected = true;
        }
      }
    } catch {
      // Keep item usable even if metadata probe fails
    } finally {
      done += 1;
      store.progressPercent = Math.min(95, 30 + Math.round((done / items.length) * 65));
      store.progressText = `正在识别各表工作表列表 (${done}/${items.length})...`;
      notifyProgressChanged();
    }
  });
}

async function loadBatchItemSheet(
  item: QaBatchItem,
  explicitSheetId?: number,
): Promise<ImportedSubtitleSheet> {
  let targetSheetId = explicitSheetId ?? item.selectedSheetId;

  if (!item.availableTabs || item.availableTabs.length === 0) {
    try {
      const info = await inspectGoogleSpreadsheetTabs(item.subtitleUrl, () =>
        hostBridge.getValidAccessToken(),
      );
      const visible = info.tabs.filter((t) => !t.hidden);
      const tabList = (visible.length > 0 ? visible : info.tabs).map((t) => ({
        sheetId: t.sheetId,
        title: t.title,
      }));
      if (tabList.length > 0) {
        item.availableTabs = tabList;
        if (targetSheetId === undefined) {
          targetSheetId = pickBestQaTabId(tabList, info.urlGid);
        }
      }
    } catch {
      // Fallback gracefully when public link export is used without OAuth
    }
  }

  const subWb = await loadSubtitleWorkbookFromGoogleUrl(item.subtitleUrl, {
    getAccessToken: () => hostBridge.getValidAccessToken(),
    fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
    explicitSheetId: targetSheetId,
  });
  const subSheet = subWb.sheets[subWb.activeSheetName];
  if (!subSheet) {
    throw new Error(`未能读取「${item.label}」的有效工作表内容`);
  }

  item.workbookSheet = subSheet;
  item.selectedSheetTitle = subSheet.sheetName;
  if (targetSheetId !== undefined) {
    item.selectedSheetId = targetSheetId;
  } else if (subSheet.sourceSheetId !== undefined) {
    item.selectedSheetId = subSheet.sourceSheetId;
  }

  if (!item.langDetected) {
    const hdr =
      subSheet.headerRows[subSheet.headerRows.length - 1]?.[subSheet.columnMap.targetCol] ?? "";
    const detected = detectWorkbookLangCode(subWb.fileName, subSheet.sheetName, hdr);
    if (detected) {
      item.langCode = detected;
      item.langDetected = true;
    }
  }

  const spec = resolveLineBreakSpec(item.langCode);
  item.readiness = assessSubtitleLineBreakReadiness(subSheet, spec);

  return subSheet;
}

export async function importQaBatchMasterFromGoogleUrl(): Promise<boolean> {
  const url = store.qa.masterSheetUrl.trim();
  if (!url) {
    store.notice = { type: "error", message: "请粘贴批量检查总表 Google 表格链接。" };
    notifyStateChanged();
    return false;
  }
  setQaBusy("loading", 15, "正在解析批量检查总表（B 列原底稿、C 列断行稿）...");
  store.notice = null;
  notifyStateChanged();

  try {
    const res = await loadQaBatchItemsFromGoogleMaster(url, () => hostBridge.getValidAccessToken());
    store.qa.batchTitle = `${res.title} · ${res.sheetName}`;
    store.qa.batchItems = res.items;
    store.qa.batchInspectingItemId = null;
    store.qa.report = null;

    if (res.items.length > 0) {
      setQaBusy("loading", 30, `正在识别 ${res.items.length} 份稿件的可用工作表（自动优先匹配已断行 Sheet）...`);
      notifyStateChanged();
      await hydrateBatchItemTabsMetadata(res.items);
    }

    const pairedCount = res.items.filter((i) => i.originalUrl).length;
    const autoBrokenCount = res.items.filter((i) => isLikelyLineBrokenTabTitle(i.selectedSheetTitle || "")).length;
    store.notice = {
      type: "info",
      message: `已解析出 ${res.items.length} 份待检查稿件（${pairedCount} 份已配对原底稿，${autoBrokenCount} 份已自动定位到已断行/成品工作表）。可在列表直接切换工作表或点「预览」核对。`,
    };
    diagLog.info(
      "批量导入",
      `已从 Google 总表解析出 ${res.items.length} 份待检查稿件（${pairedCount} 份已配对原底稿，${autoBrokenCount} 份自动匹配已断行子表）`,
    );
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析批量检查总表失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function importQaBatchMasterLocalFile(file: File): Promise<boolean> {
  setQaBusy("loading", 15, `正在解析本地批量总表 ${file.name}...`);
  store.notice = null;
  notifyStateChanged();
  try {
    const res = await loadQaBatchItemsFromLocalXlsx(new Uint8Array(await file.arrayBuffer()), file.name);
    store.qa.batchTitle = res.title;
    store.qa.batchItems = res.items;
    store.qa.batchInspectingItemId = null;
    store.qa.report = null;

    if (res.items.length > 0) {
      setQaBusy("loading", 30, `正在识别 ${res.items.length} 份稿件的可用工作表...`);
      notifyStateChanged();
      await hydrateBatchItemTabsMetadata(res.items);
    }

    const pairedCount = res.items.filter((i) => i.originalUrl).length;
    store.notice = {
      type: "info",
      message: `已从本地总表解析出 ${res.items.length} 份待检查稿件（${pairedCount} 份已配对原底稿）。可在列表切换工作表或点「预览」核对内容。`,
    };
    diagLog.info("批量导入", `已从本地文件「${file.name}」解析出 ${res.items.length} 份待检查稿件`);
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析本地总表失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function executeQaBatchQueue(opts?: {
  singleItemId?: string;
  autoWrite?: boolean;
  forceUnbroken?: boolean;
}): Promise<void> {
  const isSingle = Boolean(opts?.singleItemId);
  const targets = isSingle
    ? store.qa.batchItems.filter((i) => i.id === opts?.singleItemId)
    : store.qa.batchItems.filter((i) => i.status === "queued" || i.status === "error");

  if (targets.length === 0) {
    store.notice = { type: "info", message: "没有待检查的队列项（若某行显示「未断行(已跳过)」，请先切换其已断行工作表后再检查）。" };
    notifyStateChanged();
    return;
  }

  const singlePrecheckItem = isSingle && !opts?.forceUnbroken ? targets[0] : undefined;
  const singlePrecheckSheet = singlePrecheckItem?.workbookSheet;
  if (singlePrecheckItem && singlePrecheckSheet) {
    const it = singlePrecheckItem;
    const loadedSheet = singlePrecheckSheet;
    const spec = resolveLineBreakSpec(it.langCode);
    const rd = assessSubtitleLineBreakReadiness(loadedSheet, spec);
    it.readiness = rd;
    if (rd.isLikelyUnbroken && typeof window !== "undefined" && typeof window.confirm === "function") {
      const otherBroken = (it.availableTabs ?? []).filter(
        (t) => t.sheetId !== it.selectedSheetId && isLikelyLineBrokenTabTitle(t.title),
      );
      const hint =
        otherBroken.length > 0
          ? `\n\n检测到该表格内已有断行工作表：${otherBroken.map((t) => `「${t.title}」`).join("、")}，强烈建议先切换后再检查。`
          : "";
      const proceed = window.confirm(
        `⚠️ 「${it.label}」当前选中的工作表「${it.selectedSheetTitle || loadedSheet.sheetName}」${rd.summary}，直接检查会报大量无效错误并浪费 AI 配额。${hint}\n\n确定仍要强行检查此未断行工作表吗？`,
      );
      if (!proceed) {
        it.status = "skipped_unbroken";
        store.notice = {
          type: "error",
          message: `已拦截未断行原稿「${it.label} · ${it.selectedSheetTitle || loadedSheet.sheetName}」（${rd.summary}），请先切换已断行工作表。`,
        };
        notifyStateChanged();
        return;
      }
    }
  }

  qaAbortRequested = false;
  qaAbortController = new AbortController();
  const batchSignal = qaAbortController.signal;
  store.qa.batchRunning = true;
  setQaBusy("checking", 5, isSingle ? `准备检查「${targets[0].label}」...` : `准备批量检查 ${targets.length} 份稿件...`);
  store.notice = null;
  notifyStateChanged();

  let done = 0;
  let skippedUnbrokenCount = 0;

  for (const item of targets) {
    if (qaAbortRequested) break;
    item.status = "running";
    item.errorMessage = undefined;
    store.progressPercent = Math.round(((done + 0.15) / targets.length) * 100);
    store.progressText = isSingle
      ? `正在载入并检查：${item.label}`
      : `批量检查 (${done + 1}/${targets.length})：${item.label}`;
    notifyStateChanged();

    try {
      const subSheet = item.workbookSheet ?? (await loadBatchItemSheet(item));
      const spec = resolveLineBreakSpec(item.langCode);
      const readiness = assessSubtitleLineBreakReadiness(subSheet, spec);
      item.readiness = readiness;

      if (readiness.isLikelyUnbroken && !opts?.forceUnbroken) {
        const otherBroken = (item.availableTabs ?? []).filter(
          (t) => t.sheetId !== item.selectedSheetId && isLikelyLineBrokenTabTitle(t.title),
        );
        if (isSingle) {
          let allow = false;
          if (typeof window !== "undefined" && typeof window.confirm === "function") {
            const hint =
              otherBroken.length > 0
                ? `\n\n检测到同表格有已断行工作表：${otherBroken.map((t) => `「${t.title}」`).join("、")}。`
                : "";
            allow = window.confirm(
              `⚠️ 「${item.label}」工作表「${subSheet.sheetName}」${readiness.summary}，直接检查会浪费 AI 配额。${hint}\n\n确定仍要强行检查吗？`,
            );
          }
          if (!allow) {
            item.status = "skipped_unbroken";
            item.errorMessage = `${readiness.summary}${otherBroken.length > 0 ? `；请切换为「${otherBroken[0].title}」` : ""}`;
            skippedUnbrokenCount += 1;
            diagLog.warn("防误检拦截", `已拦截未断行原稿「${item.label} · ${subSheet.sheetName}」：${readiness.summary}`);
            done += 1;
            notifyStateChanged();
            continue;
          }
        } else {
          item.status = "skipped_unbroken";
          item.errorMessage = `${readiness.summary}${otherBroken.length > 0 ? `；可切换为「${otherBroken[0].title}」` : "；疑似尚未断行"}`;
          skippedUnbrokenCount += 1;
          diagLog.warn("防误检跳过", `批量检查自动跳过未断行原稿「${item.label} · ${subSheet.sheetName}」：${readiness.summary}`);
          done += 1;
          notifyStateChanged();
          continue;
        }
      }

      let origSheet: ImportedSubtitleSheet | null = item.originalSheet ?? null;
      if (!origSheet && item.originalUrl && store.qa.options.checkOriginalDiff) {
        try {
          const origWb = await loadSubtitleWorkbookFromGoogleUrl(item.originalUrl, {
            getAccessToken: () => hostBridge.getValidAccessToken(),
            fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
          });
          origSheet = origWb.sheets[origWb.activeSheetName] ?? null;
          item.originalSheet = origSheet;
        } catch {
          // Continue even if original script is inaccessible
        }
      }

      const geminiClient = await resolveOptionalGeminiClientForQa(spec.code);
      const report = await runSubtitleQaAudit({
        sheet: subSheet,
        langSpec: spec,
        options: store.qa.options,
        originalSheet: origSheet,
        geminiClient,
        onProgress: (percent, message) => {
          const basePct = (done / targets.length) * 100;
          const spanPct = (1 / targets.length) * 100;
          store.progressPercent = Math.min(99, Math.round(basePct + (percent / 100) * spanPct));
          store.progressText =
            targets.length > 1
              ? `批量检查 (${done + 1}/${targets.length}) ${item.label}：${message}`
              : `${item.label}：${message}`;
          notifyProgressChanged();
        },
        shouldStop: () => qaAbortRequested,
        signal: batchSignal,
      });

      item.workbookSheet = subSheet;
      item.report = report;
      item.errorCount = report.stats.errorCount;
      item.warnCount = report.stats.warnCount;
      item.fixableCount = report.stats.fixableCount;
      item.status = "checked";

      if (store.qa.batchInspectingItemId === item.id) {
        store.qa.report = report;
      }

      if (opts?.autoWrite && !qaAbortRequested) {
        item.status = "writing";
        setQaBusy("writing", store.progressPercent, `正在写回「${item.label}」的 _已检查 副本...`);
        notifyStateChanged();
        const written = await writeQaResultToGoogleSheet(
          "",
          subSheet,
          report,
          () => hostBridge.getValidAccessToken(),
          true,
        );
        item.outputSheetUrl = written.sheetUrl;
        item.status = "written";
        setQaBusy("checking", store.progressPercent, store.progressText);
      }
    } catch (err) {
      item.status = "error";
      item.errorMessage = err instanceof Error ? err.message : String(err);
    }

    done += 1;
    notifyStateChanged();
  }

  qaAbortController = null;
  store.qa.batchRunning = false;
  setQaBusy("idle");
  const singleTarget = isSingle ? targets[0] : undefined;
  store.notice = qaAbortRequested
    ? {
        type: "info",
        message: `已停止批量检查（已完成 ${done}/${targets.length} 份）。`,
      }
    : singleTarget && singleTarget.status === "skipped_unbroken"
      ? {
          type: "error",
          message: `已拦截未断行原稿「${singleTarget.label}」：${singleTarget.errorMessage || "疑似尚未断行"}`,
        }
      : singleTarget && singleTarget.report
        ? {
            type: "info",
            message: `「${singleTarget.label}」检查完成：错误 ${singleTarget.report.stats.errorCount} 处、警告 ${singleTarget.report.stats.warnCount} 处、可一键修复 ${singleTarget.report.stats.fixableCount} 处。`,
          }
        : skippedUnbrokenCount > 0
          ? {
              type: "error",
              message: `批量检查完成（处理 ${done} 份，其中 ${skippedUnbrokenCount} 份因疑似未断行原稿已自动跳过以防浪费配额，请先切换其工作表后再检查）。`,
            }
          : {
              type: "info",
              message: `批量检查完成（共处理 ${done} 份稿件）。`,
            };
  notifyStateChanged();
}

export async function writeQaBatchItemToGoogleSheet(itemId: string): Promise<void> {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item || !item.workbookSheet || !item.report) return;
  item.status = "writing";
  setQaBusy("writing", 30, `正在为「${item.label}」生成 _已检查 副本子表...`);
  notifyStateChanged();
  try {
    const written = await writeQaResultToGoogleSheet(
      "",
      item.workbookSheet,
      item.report,
      () => hostBridge.getValidAccessToken(),
      true,
    );
    item.outputSheetUrl = written.sheetUrl;
    item.status = "written";
    if (store.qa.batchInspectingItemId === item.id) {
      store.qa.lastWrittenUrl = written.sheetUrl;
    }
    store.notice = {
      type: "info",
      message: `已为「${item.label}」新建副本子表「${written.sheetTitle}」。`,
    };
    diagLog.info("副本写回", `已为「${item.label}」新建副本子表「${written.sheetTitle}」`);
  } catch (err) {
    item.status = "error";
    item.errorMessage = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `写回失败：${item.errorMessage}` };
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export async function inspectQaBatchItem(itemId: string): Promise<boolean> {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item) return false;

  if (!item.workbookSheet) {
    setQaBusy("loading", 25, `正在加载「${item.label}」表格预览（尚未开始检查）...`);
    store.notice = null;
    notifyStateChanged();
    try {
      const sheet = await loadBatchItemSheet(item);
      const rd = item.readiness;
      diagLog.info(
        "批量预览",
        `已载入「${item.label}」工作表「${sheet.sheetName}」（${sheet.rows.length} 行 · 语种 ${item.langCode}${rd ? ` · ${rd.atRowCount} 处 @` : ""}）`,
      );
      if (rd?.isLikelyUnbroken) {
        item.status = "skipped_unbroken";
        item.errorMessage = rd.summary;
        store.notice = {
          type: "error",
          message: `⚠️ 「${item.label}」工作表「${sheet.sheetName}」${rd.summary}，请切换为已断行工作表后再检查！`,
        };
      } else {
        store.notice = {
          type: "info",
          message: `已加载「${item.label}」工作表「${sheet.sheetName}」（${sheet.rows.length} 行${rd ? ` · 含 ${rd.atRowCount} 处 @` : ""}），核对内容无误后可点击「开始检查此表」。`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      item.errorMessage = msg;
      store.notice = { type: "error", message: `加载「${item.label}」预览失败：${msg}` };
      diagLog.error("批量预览", `载入「${item.label}」失败：${msg}`);
      return false;
    } finally {
      setQaBusy("idle");
      notifyStateChanged();
    }
  } else {
    store.notice = null;
  }

  store.qa.batchInspectingItemId = itemId;
  store.qa.report = item.report ?? null;
  store.qa.filter = "all";
  store.qa.searchQuery = "";
  store.qa.viewMode = "sheet";
  notifyStateChanged();
  return true;
}

export async function switchQaBatchItemSheet(itemId: string, sheetId: number): Promise<boolean> {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item || item.selectedSheetId === sheetId) return false;

  const pickedTab = item.availableTabs?.find((t) => t.sheetId === sheetId);
  const isCurrentlyInspecting = store.qa.batchInspectingItemId === item.id;

  if (!isCurrentlyInspecting) {
    item.selectedSheetId = sheetId;
    item.selectedSheetTitle = pickedTab?.title ?? item.selectedSheetTitle;
    item.workbookSheet = undefined;
    item.readiness = undefined;
    item.report = undefined;
    item.errorCount = 0;
    item.warnCount = 0;
    item.fixableCount = 0;
    item.status = "queued";
    item.errorMessage = undefined;
    notifyStateChanged();
    return true;
  }

  setQaBusy("loading", 30, `正在加载「${item.label}」工作表「${pickedTab?.title ?? ""}」...`);
  store.notice = null;
  notifyStateChanged();

  try {
    const sheet = await loadBatchItemSheet(item, sheetId);
    const rd = item.readiness;
    item.report = undefined;
    item.errorCount = 0;
    item.warnCount = 0;
    item.fixableCount = 0;
    item.status = rd?.isLikelyUnbroken ? "skipped_unbroken" : "queued";
    item.errorMessage = rd?.isLikelyUnbroken ? rd.summary : undefined;
    store.qa.report = null;
    store.qa.filter = "all";
    diagLog.info(
      "批量预览",
      `「${item.label}」已切换至工作表「${sheet.sheetName}」（${sheet.rows.length} 行${rd ? ` · ${rd.atRowCount} 处 @` : ""}）`,
    );
    store.notice = rd?.isLikelyUnbroken
      ? {
          type: "error",
          message: `⚠️ 工作表「${sheet.sheetName}」${rd.summary}，建议切换为已断行工作表后再检查。`,
        }
      : {
          type: "info",
          message: `已切换至工作表「${sheet.sheetName}」（${sheet.rows.length} 行${rd ? ` · 含 ${rd.atRowCount} 处 @` : ""}），确认内容后可点「开始检查此表」。`,
        };
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `切换工作表失败：${msg}` };
    return false;
  } finally {
    setQaBusy("idle");
    notifyStateChanged();
  }
}

export function updateQaBatchItemLang(itemId: string, langCode: string): void {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item || !langCode || item.langCode === langCode) return;
  item.langCode = langCode;
  item.langDetected = true;
  if (item.workbookSheet) {
    const rd = assessSubtitleLineBreakReadiness(item.workbookSheet, resolveLineBreakSpec(langCode));
    item.readiness = rd;
    if (item.status === "skipped_unbroken" && !rd.isLikelyUnbroken) {
      item.status = "queued";
      item.errorMessage = undefined;
    }
  }
  notifyStateChanged();
}

export function updateQaBatchItemTargetCol(itemId: string, targetCol: number): void {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item?.workbookSheet || targetCol < 0) return;
  if (item.workbookSheet.columnMap.targetCol === targetCol) return;
  item.workbookSheet.columnMap.targetCol = targetCol;
  const rd = assessSubtitleLineBreakReadiness(
    item.workbookSheet,
    resolveLineBreakSpec(item.langCode),
  );
  item.readiness = rd;
  item.report = undefined;
  item.errorCount = 0;
  item.warnCount = 0;
  item.fixableCount = 0;
  item.status = rd.isLikelyUnbroken ? "skipped_unbroken" : "queued";
  item.errorMessage = rd.isLikelyUnbroken ? rd.summary : undefined;
  if (store.qa.batchInspectingItemId === item.id) {
    store.qa.report = null;
  }
  notifyStateChanged();
}
