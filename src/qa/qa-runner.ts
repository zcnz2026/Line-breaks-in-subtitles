import { GeminiPoolExhaustedError, type GeminiPoolClient } from "../ai/gemini-client";
import type { ImportedSubtitleSheet, LineBreakLanguageSpec } from "../linebreak/types";
import { diagLog } from "../platform/diag-log";
import { disambiguateIntegrityIssuesWithAi, runAiDualStageReview } from "./ai-reviewer";
import { runFormatRules } from "./format-rules";
import { runIntegrityRules } from "./integrity-rules";
import { runRegexRules } from "./regex-rules";
import { analyzeAndGroupSheetRows } from "./row-grouper";
import { runStyleRules } from "./style-rules";
import { generatePinyinColumn } from "./transliterator";
import {
  DEFAULT_QA_OPTIONS,
  type QaAssistColumns,
  type QaIssue,
  type QaModuleId,
  type QaOptions,
  type QaRunReport,
  type QaSummaryStats,
} from "./types";

const NO_SPACE_LANGS = new Set(["th", "my", "km", "lo", "ja"]);

export interface RunSubtitleQaParams {
  sheet: ImportedSubtitleSheet;
  langSpec: LineBreakLanguageSpec;
  options?: Partial<QaOptions>;
  /** Optional original pre-linebreak script sheet (e.g. from master sheet D col) for Sub-feature 14 diff */
  originalSheet?: ImportedSubtitleSheet | null;
  /** Optional Gemini client for AI PART 1 / PART 2 / AI pinyin / integrity disambiguation */
  geminiClient?: GeminiPoolClient | null;
  onProgress?: (percent: number, message: string) => void;
  shouldStop?: () => boolean;
  signal?: AbortSignal;
}

export function computeQaStats(
  totalRows: number,
  checkedSubtitleRows: number,
  issues: QaIssue[],
): QaSummaryStats {
  const byModule: Record<QaModuleId, number> = {
    format: 0,
    style: 0,
    integrity: 0,
    regex: 0,
    assist: 0,
    ai: 0,
  };
  let errorCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  let fixableCount = 0;

  for (const iss of issues) {
    byModule[iss.module] = (byModule[iss.module] ?? 0) + 1;
    if (iss.severity === "error") errorCount += 1;
    else if (iss.severity === "warn") warnCount += 1;
    else infoCount += 1;
    if (iss.fixKind) fixableCount += 1;
  }

  return {
    totalRows,
    checkedSubtitleRows,
    errorCount,
    warnCount,
    infoCount,
    fixableCount,
    byModule,
  };
}

/**
 * Unified QA Audit Orchestrator executing all enabled sub-features across Modules 1–6.
 */
export async function runSubtitleQaAudit(params: RunSubtitleQaParams): Promise<QaRunReport> {
  const { sheet, langSpec, originalSheet, geminiClient, onProgress, shouldStop, signal } = params;
  const options: QaOptions = { ...DEFAULT_QA_OPTIONS, ...(params.options ?? {}) };
  const isSpaceDelimited = !NO_SPACE_LANGS.has(langSpec.code);
  const t0 = Date.now();

  diagLog.info(
    "字幕检查",
    `开始检查「${sheet.sheetName}」· 语种 ${langSpec.name} (${langSpec.mode === "char" ? `单行≤${langSpec.singleMax}字` : "尺子模式"}) · 共 ${sheet.rows.length} 行`,
  );

  const yieldToUi = () =>
    typeof window !== "undefined" ? new Promise<void>((r) => setTimeout(r, 0)) : Promise.resolve();

  onProgress?.(5, "正在归并父子拆屏行与继承样式上下文...");
  await yieldToUi();
  const { analyzedRows, groups } = analyzeAndGroupSheetRows(sheet, isSpaceDelimited);
  const contCount = analyzedRows.filter((r) => r.isContinuation).length;
  const emptyCount = analyzedRows.filter((r) => r.isCompletelyEmpty).length;
  diagLog.info(
    "字幕检查",
    `行结构解析完成：逻辑句组 ${groups.length} 组，拆屏续行 ${contCount} 行，完全空白行 ${emptyCount} 行`,
  );

  const issues: QaIssue[] = [];

  // Module 1: Hard format & line-break rules (8 sub-features)
  onProgress?.(18, "检查断行与格式硬规则（字符上限、@、均衡度、.@、空格、公式、空行）...");
  await yieldToUi();
  const fmtIssues = runFormatRules(analyzedRows, langSpec, options);
  issues.push(...fmtIssues);
  diagLog.info("硬规则", `断行与格式硬规则检查完成：命中 ${fmtIssues.length} 项`);

  // Module 2: Green highlight, Dark Red 1 + Bold, Rich text & Bible copyright notice (3 sub-features)
  onProgress?.(30, "检查高亮绿底色、深红加粗字体样式与圣经版权提示...");
  await yieldToUi();
  const styleIssues = runStyleRules(analyzedRows, options);
  issues.push(...styleIssues);
  diagLog.info("样式检查", `底色与字体样式检查完成：命中 ${styleIssues.length} 项`);

  // Module 3: Number consistency, duplicate check & original script diff (3 sub-features)
  onProgress?.(42, "核对数字一致性、合并续行排重与原定稿防删字对比...");
  await yieldToUi();
  let integrityIssues = runIntegrityRules(analyzedRows, groups, langSpec, options, originalSheet);
  diagLog.info(
    "完整性核对",
    `数字/排重${originalSheet ? `/原定稿(${originalSheet.sheetName})Diff` : ""} 初筛完成：命中 ${integrityIssues.length} 项`,
  );
  let aiPoolExhaustedReason = "";
  if (
    options.useAiForIntegrityDisambiguation &&
    geminiClient &&
    integrityIssues.length > 0 &&
    !shouldStop?.()
  ) {
    onProgress?.(48, "调用 AI 辅助复判可疑排重与拼写数字...");
    const beforeCnt = integrityIssues.length;
    try {
      integrityIssues = await disambiguateIntegrityIssuesWithAi(
        integrityIssues,
        analyzedRows,
        geminiClient,
        langSpec,
        signal,
      );
      diagLog.info(
        "完整性核对",
        `AI 辅助消歧完成：过滤误报 ${Math.max(0, beforeCnt - integrityIssues.length)} 项，保留 ${integrityIssues.length} 项`,
      );
    } catch (err) {
      if (err instanceof GeminiPoolExhaustedError) {
        aiPoolExhaustedReason = err.message;
      } else {
        throw err;
      }
    }
  }
  issues.push(...integrityIssues);

  // Module 4: Character-mode language punctuation & regex rules (3 sub-features; skips ruler-mode scripts)
  onProgress?.(55, "执行字符型语种标点与剧本引号正则检查...");
  const regexRes = runRegexRules(analyzedRows, langSpec, options);
  issues.push(...regexRes.issues);
  if (regexRes.skippedRulerLang) {
    diagLog.info("标点正则", `${langSpec.name} 为尺子型语系，按设置自动跳过标点正则检查`);
  } else {
    diagLog.info("标点正则", `${langSpec.name} 标点与剧本引号正则检查完成：命中 ${regexRes.issues.length} 项`);
  }

  // Module 5: Assist tools (1-to-1 Pinyin column & Back-translation column)
  const assist: QaAssistColumns = {
    pinyinByRow: {},
    pinyinEngine: "none",
    insertBackTranslateCol: options.insertBackTranslateCol,
    backTranslateTarget: options.backTranslateTarget,
  };

  if (options.generatePinyinCol && !shouldStop?.() && !signal?.aborted) {
    onProgress?.(62, "生成非拉丁语种逐行拼音列...");
    const pyRes = await generatePinyinColumn(analyzedRows, langSpec, {
      geminiClient,
      includeAudio: options.generateAudioPinyin,
      onProgress: (p, msg) => onProgress?.(62 + Math.round(p * 0.14), msg),
      shouldStop,
      signal,
    });
    assist.pinyinByRow = pyRes.pinyinByRow;
    assist.audioPinyinByRow = pyRes.audioPinyinByRow;
    assist.pinyinEngine = pyRes.engine;

    const pyCount = Object.keys(pyRes.pinyinByRow).length;
    if (pyRes.warning) {
      diagLog.warn("拼音列", pyRes.warning);
      issues.push({
        id: "assist_pinyin_warn",
        module: "assist",
        ruleId: "assist_pinyin_ready",
        severity: "info",
        rowIndex: -1,
        excelRowNumber: 0,
        smartLineId: "全局",
        title: "拼音列生成提示",
        detail: pyRes.warning,
      });
    } else if (pyCount > 0) {
      diagLog.info(
        "拼音列",
        `已生成 ${pyCount} 行拼音（引擎：${pyRes.engine === "local_deterministic" ? "本地离线确定性音译" : "Gemini 批量逐行转写"}）`,
      );
      issues.push({
        id: "assist_pinyin_ok",
        module: "assist",
        ruleId: "assist_pinyin_ready",
        severity: "info",
        rowIndex: -1,
        excelRowNumber: 0,
        smartLineId: "全局",
        title: `已生成 ${pyCount} 行拼音/转写列（${pyRes.engine === "local_deterministic" ? "本地离线音译" : "Gemini 批量逐行转写"}）`,
        detail: "写回「_已检查」副本表或导出 .xlsx 时将自动插入到目标字幕列紧邻左侧（1 对 1 严格对齐，不受双引号影响）",
      });
    }
  }

  if (options.insertBackTranslateCol) {
    diagLog.info("反翻译列", `已启用谷歌反翻译列（目标语言：${options.backTranslateTarget}）`);
    issues.push({
      id: "assist_bt_ok",
      module: "assist",
      ruleId: "assist_back_translate_ready",
      severity: "info",
      rowIndex: -1,
      excelRowNumber: 0,
      smartLineId: "全局",
      title: `已启用谷歌反翻译列（目标：${options.backTranslateTarget === "ZH" ? "中文" : "英文"}）`,
      detail: "写回「_已检查」副本表或导出 .xlsx 时将在目标列左侧自动插入 =GoogleTranslate(...) 公式列",
    });
  }

  // Module 6: AI dual-stage deep audit (PART 1 line-break semantics & PART 2 fatal translation/punct/caps)
  if ((options.runAiPart1LineBreak || options.runAiPart2Translation) && !shouldStop?.() && !signal?.aborted) {
    if (aiPoolExhaustedReason) {
      diagLog.warn("AI 终审", "密钥池在前述步骤已达配额上限或拥堵，自动跳过 AI 深度审核并保留全部规则体检结果");
      issues.push({
        id: "ai_pool_interrupted",
        module: "ai",
        ruleId: options.runAiPart1LineBreak ? "ai_part1_linebreak" : "ai_part2_translation",
        severity: "warn",
        rowIndex: -1,
        excelRowNumber: 0,
        smartLineId: "全局",
        title: "AI 深度审核未执行（密钥池已满额或拥堵，已保留全部纯规则检查结果）",
        detail: aiPoolExhaustedReason,
      });
    } else if (!geminiClient) {
      diagLog.warn("AI 终审", "未配置有效 AI 密钥，已跳过 AI 深度审核（其余纯规则检查已完成）");
      issues.push({
        id: "ai_no_client_warn",
        module: "ai",
        ruleId: "ai_part1_linebreak",
        severity: "warn",
        rowIndex: -1,
        excelRowNumber: 0,
        smartLineId: "全局",
        title: "未配置 Gemini API 密钥，已跳过 AI 深度审核",
        detail: "请在顶部「API 密钥池」中配置密钥后再开启 AI 阶段一 / 阶段二审核",
      });
    } else {
      const aiIssues = await runAiDualStageReview({
        geminiClient,
        spec: langSpec,
        groups,
        analyzedRows,
        runPart1: options.runAiPart1LineBreak,
        runPart2: options.runAiPart2Translation,
        onProgress: (p, msg) => onProgress?.(78 + Math.round(p * 0.2), msg),
        shouldStop,
        signal,
      });
      issues.push(...aiIssues);
      const realAiCount = aiIssues.filter((i) => i.id !== "ai_pool_interrupted").length;
      const wasInterrupted = aiIssues.some((i) => i.id === "ai_pool_interrupted");
      diagLog.info(
        "AI 终审",
        wasInterrupted
          ? `AI 深度终审因配额/拥堵提前中止（已保留已完成批次检出的 ${realAiCount} 项语义/翻译问题）`
          : `AI 深度终审完成：共检出 ${realAiCount} 项语义/翻译问题`,
      );
    }
  }

  // Sort issues naturally: sheet-wide notices first, then by excelRowNumber ascending, error before warn before info
  const sevOrder = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => {
    if (a.excelRowNumber !== b.excelRowNumber) return a.excelRowNumber - b.excelRowNumber;
    return sevOrder[a.severity] - sevOrder[b.severity];
  });

  const checkedSubtitleRows = analyzedRows.filter((r) => !r.isCompletelyEmpty && r.target.trim()).length;
  const stats = computeQaStats(analyzedRows.length, checkedSubtitleRows, issues);
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);

  diagLog.info(
    "字幕检查",
    `全部检查完成（耗时 ${elapsedSec}s）：受检 ${checkedSubtitleRows} 屏，错误 ${stats.errorCount}，警告 ${stats.warnCount}，提示 ${stats.infoCount}，可一键修复 ${stats.fixableCount} 处`,
  );

  onProgress?.(100, `检查完成：共检出 ${stats.errorCount} 处错误、${stats.warnCount} 处警告、${stats.infoCount} 条提示`);

  return {
    sheetName: sheet.sheetName,
    langSpec,
    options,
    generatedAt: new Date().toISOString(),
    analyzedRows,
    groups,
    issues,
    assist,
    stats,
    regexSkippedRulerLang: regexRes.skippedRulerLang,
    ...(originalSheet ? { originalSheetName: originalSheet.sheetName } : {}),
  };
}
