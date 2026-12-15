import type { GeminiPoolClient } from "../ai/gemini-client";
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
import { runSubtitleQaAudit } from "../qa/qa-runner";
import { getPinyinStrategyForLang } from "../qa/transliterator";
import { buildQaReportXlsxBytes } from "../qa/xlsx-qa-writer";
import { buildRequiredGeminiClient } from "./linebreak-batch-runner";
import { promptSingleSheetSelection } from "./linebreak-sheet-picker-dialog";
import { notifyProgressChanged, notifyStateChanged, store } from "./state";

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

  store.busy = true;
  store.progressPercent = 15;
  store.progressText = "正在读取待检查 Google 表格...";
  store.notice = null;
  notifyStateChanged();

  let explicitSheetId: number | undefined;
  try {
    const info = await inspectGoogleSpreadsheetTabs(rawUrl, () => hostBridge.getValidAccessToken());
    if (info.sourceCandidateTabs.length > 1) {
      store.busy = false;
      store.progressPercent = 0;
      store.progressText = "";
      notifyStateChanged();
      const picked = await promptSingleSheetSelection(
        info.spreadsheetTitle,
        info.sourceCandidateTabs,
        info.urlGid,
      );
      if (picked === null) return false;
      explicitSheetId = picked;
      store.busy = true;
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

    store.notice = {
      type: "info",
      message: `已载入待检稿「${wb.fileName} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行），已在右侧展示原样预览，点击「开始检查」即可体检。`,
    };
    diagLog.info("字幕检查", `已载入 Google 表格「${wb.fileName} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行）`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `载入待检表格失败：${msg}` };
    diagLog.error("QA", "Import Google Sheet failed", msg);
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
    notifyStateChanged();
  }
}

export async function importQaLocalFile(file: File): Promise<boolean> {
  store.busy = true;
  store.progressPercent = 20;
  store.progressText = `正在解析本地文件 ${file.name}...`;
  store.notice = null;
  notifyStateChanged();

  try {
    const isCsv = /\.(?:csv|tsv)$/i.test(file.name);
    const wb = isCsv
      ? parseCsvToSubtitleWorkbook(await file.text(), file.name)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(await file.arrayBuffer()), file.name);
    const sheet = wb.sheets[wb.activeSheetName];
    const hdr = sheet?.headerRows[sheet.headerRows.length - 1]?.[sheet.columnMap.targetCol] ?? "";
    const detected = detectWorkbookLangCode(wb.fileName, wb.activeSheetName, hdr);

    store.qa.workbook = wb;
    store.qa.report = null;
    store.qa.lastWrittenUrl = "";
    if (detected) store.qa.langCode = detected;

    store.notice = {
      type: "info",
      message: `已导入本地待检稿「${file.name} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行），右侧已展示表格预览。`,
    };
    diagLog.info("字幕检查", `已导入本地稿件「${file.name} · ${wb.activeSheetName}」（${sheet?.rows.length ?? 0} 行）`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `解析文件失败：${msg}` };
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
    notifyStateChanged();
  }
}

export async function importQaOriginalFromGoogleUrl(): Promise<boolean> {
  const rawUrl = store.qa.originalSheetUrl.trim();
  if (!rawUrl) {
    store.notice = { type: "error", message: "请先粘贴原定稿（供稿总表 D 列）Google 表格链接。" };
    notifyStateChanged();
    return false;
  }
  store.busy = true;
  store.progressPercent = 20;
  store.progressText = "正在载入原定稿用于防删字/串位比对...";
  notifyStateChanged();

  try {
    const wb = await loadSubtitleWorkbookFromGoogleUrl(rawUrl, {
      getAccessToken: () => hostBridge.getValidAccessToken(),
      fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
    });
    store.qa.originalWorkbook = wb;
    store.notice = {
      type: "info",
      message: `已绑定原定稿「${wb.fileName} · ${wb.activeSheetName}」，检查时将自动比对漏字与串位。`,
    };
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `载入原定稿失败：${msg}` };
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
    notifyStateChanged();
  }
}

export async function importQaOriginalLocalFile(file: File): Promise<boolean> {
  store.busy = true;
  store.progressPercent = 20;
  store.progressText = `正在解析原定稿 ${file.name}...`;
  notifyStateChanged();
  try {
    const isCsv = /\.(?:csv|tsv)$/i.test(file.name);
    const wb = isCsv
      ? parseCsvToSubtitleWorkbook(await file.text(), file.name)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(await file.arrayBuffer()), file.name);
    store.qa.originalWorkbook = wb;
    store.notice = {
      type: "info",
      message: `已绑定本地原定稿「${file.name} · ${wb.activeSheetName}」。`,
    };
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析原定稿失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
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
  const sheet = getActiveQaSheet();
  if (!sheet) {
    store.notice = { type: "error", message: "请先导入待检查的字幕表格（Google 链接或本地 .xlsx/.csv）。" };
    notifyStateChanged();
    return false;
  }

  qaAbortRequested = false;
  qaAbortController = new AbortController();
  const activeSignal = qaAbortController.signal;
  store.busy = true;
  store.progressPercent = 4;
  store.progressText = "准备执行字幕全项检查...";
  store.notice = null;
  notifyStateChanged();

  try {
    const spec = resolveLineBreakSpec(store.qa.langCode);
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
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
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
  const sheet = getActiveQaSheet();
  const report = store.qa.report;
  if (!sheet || !report) {
    store.notice = { type: "error", message: "请先完成字幕检查后再写回 Google 副本子表。" };
    notifyStateChanged();
    return false;
  }

  store.busy = true;
  store.progressPercent = 30;
  store.progressText = `正在克隆新建副本子表「${sheet.sheetName}_已检查」...`;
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
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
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
  const base = (store.qa.workbook?.fileName || sheet.sheetName || "字幕检查")
    .replace(/\.(?:xlsx|csv|tsv)$/i, "");
  triggerXlsxDownload(bytes, `${base}_已检查.xlsx`);
  diagLog.info("导出 Excel", `已导出本地文件「${base}_已检查.xlsx」`);
  store.notice = {
    type: "info",
    message: `已导出「${base}_已检查.xlsx」（含「_已检查」副本表与「检查报告汇总」双工作表）。`,
  };
  notifyStateChanged();
}

// --- Batch Master Sheet QA (e.g. 新闻报道-供稿 D col <-> J col) ---

export async function importQaBatchMasterFromGoogleUrl(): Promise<boolean> {
  const url = store.qa.masterSheetUrl.trim();
  if (!url) {
    store.notice = { type: "error", message: "请粘贴供稿总表 Google 表格链接。" };
    notifyStateChanged();
    return false;
  }
  store.busy = true;
  store.progressPercent = 20;
  store.progressText = "正在解析供稿总表（D 列原定稿 ↔ J 列断行稿）...";
  notifyStateChanged();

  try {
    const res = await loadQaBatchItemsFromGoogleMaster(url, () => hostBridge.getValidAccessToken());
    store.qa.batchTitle = `${res.title} · ${res.sheetName}`;
    store.qa.batchItems = res.items;
    store.qa.batchInspectingItemId = null;
    store.notice = {
      type: "info",
      message: `已从供稿总表解析出 ${res.items.length} 份待巡检字幕稿（其中 ${res.items.filter((i) => i.originalUrl).length} 份已自动配对 D 列原定稿）。`,
    };
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析供稿总表失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
    notifyStateChanged();
  }
}

export async function importQaBatchMasterLocalFile(file: File): Promise<boolean> {
  store.busy = true;
  store.progressPercent = 20;
  store.progressText = `正在解析本地供稿总表 ${file.name}...`;
  notifyStateChanged();
  try {
    const res = await loadQaBatchItemsFromLocalXlsx(new Uint8Array(await file.arrayBuffer()), file.name);
    store.qa.batchTitle = res.title;
    store.qa.batchItems = res.items;
    store.qa.batchInspectingItemId = null;
    store.notice = {
      type: "info",
      message: `已从本地总表解析出 ${res.items.length} 份待巡检稿件。`,
    };
    return true;
  } catch (err) {
    store.notice = {
      type: "error",
      message: `解析本地总表失败：${err instanceof Error ? err.message : String(err)}`,
    };
    return false;
  } finally {
    store.busy = false;
    store.progressPercent = 0;
    store.progressText = "";
    notifyStateChanged();
  }
}

export async function executeQaBatchQueue(opts?: {
  singleItemId?: string;
  autoWrite?: boolean;
}): Promise<void> {
  const targets = opts?.singleItemId
    ? store.qa.batchItems.filter((i) => i.id === opts.singleItemId)
    : store.qa.batchItems.filter((i) => i.status === "queued" || i.status === "error");

  if (targets.length === 0) {
    store.notice = { type: "info", message: "没有待检查的队列项。" };
    notifyStateChanged();
    return;
  }

  qaAbortRequested = false;
  qaAbortController = new AbortController();
  const batchSignal = qaAbortController.signal;
  store.qa.batchRunning = true;
  store.busy = true;
  notifyStateChanged();

  let done = 0;
  for (const item of targets) {
    if (qaAbortRequested) break;
    item.status = "running";
    item.errorMessage = undefined;
    store.progressPercent = Math.round(((done + 0.2) / targets.length) * 100);
    store.progressText = `批量巡检 (${done + 1}/${targets.length})：${item.label}`;
    notifyStateChanged();

    try {
      const subWb = await loadSubtitleWorkbookFromGoogleUrl(item.subtitleUrl, {
        getAccessToken: () => hostBridge.getValidAccessToken(),
        fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
      });
      const subSheet = subWb.sheets[subWb.activeSheetName];

      let origSheet: ImportedSubtitleSheet | null = null;
      if (item.originalUrl && store.qa.options.checkOriginalDiff) {
        try {
          const origWb = await loadSubtitleWorkbookFromGoogleUrl(item.originalUrl, {
            getAccessToken: () => hostBridge.getValidAccessToken(),
            fetchPublicXlsxBytes: (id) => hostBridge.fetchPublicSheetXlsxBytes(id),
          });
          origSheet = origWb.sheets[origWb.activeSheetName] ?? null;
        } catch {
          // Continue even if original script is inaccessible
        }
      }

      const spec = resolveLineBreakSpec(item.langCode);
      const geminiClient = await resolveOptionalGeminiClientForQa(spec.code);
      const report = await runSubtitleQaAudit({
        sheet: subSheet,
        langSpec: spec,
        options: store.qa.options,
        originalSheet: origSheet,
        geminiClient,
        shouldStop: () => qaAbortRequested,
        signal: batchSignal,
      });

      item.workbookSheet = subSheet;
      item.report = report;
      item.errorCount = report.stats.errorCount;
      item.warnCount = report.stats.warnCount;
      item.fixableCount = report.stats.fixableCount;
      item.status = "checked";

      if (opts?.autoWrite && !qaAbortRequested) {
        item.status = "writing";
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
  store.busy = false;
  store.progressPercent = 0;
  store.progressText = "";
  store.notice = {
    type: "info",
    message: qaAbortRequested
      ? `已暂停批量巡检（已完成 ${done}/${targets.length} 份）。`
      : `批量巡检完成（共处理 ${done} 份稿件）。`,
  };
  notifyStateChanged();
}

export async function writeQaBatchItemToGoogleSheet(itemId: string): Promise<void> {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item || !item.workbookSheet || !item.report) return;
  item.status = "writing";
  store.busy = true;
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
    store.notice = {
      type: "info",
      message: `已为「${item.label}」新建副本子表「${written.sheetTitle}」。`,
    };
  } catch (err) {
    item.status = "error";
    item.errorMessage = err instanceof Error ? err.message : String(err);
    store.notice = { type: "error", message: `写回失败：${item.errorMessage}` };
  } finally {
    store.busy = false;
    notifyStateChanged();
  }
}

export function inspectQaBatchItem(itemId: string): void {
  const item = store.qa.batchItems.find((i) => i.id === itemId);
  if (!item || !item.report) return;
  store.qa.batchInspectingItemId = itemId;
  store.qa.report = item.report;
  store.qa.filter = "all";
  notifyStateChanged();
}
