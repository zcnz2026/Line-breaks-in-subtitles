import type {
  CellRichTextRun,
  ImportedSubtitleRow,
  ImportedSubtitleSheet,
  LineBreakLanguageSpec,
} from "../linebreak/types";

export type QaModuleId =
  | "format"
  | "style"
  | "integrity"
  | "regex"
  | "assist"
  | "ai";

export type QaSeverity = "error" | "warn" | "info";

export type QaRuleId =
  // Module 1: Format & Linebreak hard rules (8 sub-features)
  | "fmt_short_has_at"
  | "fmt_long_missing_at"
  | "fmt_half_over_limit"
  | "fmt_multi_at"
  | "fmt_edge_at"
  | "fmt_at_spaces"
  | "fmt_at_imbalance"
  | "fmt_period_before_at"
  | "fmt_manual_newline"
  | "fmt_extra_spaces"
  | "fmt_target_formula"
  | "fmt_empty_row"
  | "fmt_no_subtitle_note"
  // Module 2: Fill & Font styles (3 sub-features)
  | "style_missing_green"
  | "style_wrong_green_subtitle"
  | "style_wrong_green_other"
  | "style_unexpected_fill"
  | "style_missing_god_red_bold"
  | "style_wrong_red_bold"
  | "style_partial_red_bold"
  | "style_rich_text_check"
  | "style_bible_copyright_notice"
  // Module 3: Integrity & Cross-table diff (3 sub-features)
  | "int_number_mismatch"
  | "int_duplicate_suspect"
  | "int_original_diff_text"
  | "int_original_diff_order"
  | "int_original_diff_missing"
  // Module 4: Language punctuation & regex (3 sub-features)
  | "regex_illegal_char"
  | "regex_punct_spacing"
  | "regex_punct_sequence"
  | "regex_dash_norm"
  | "regex_quote_override"
  | "regex_lang_special"
  // Module 5: Assist tools (2 sub-features)
  | "assist_pinyin_ready"
  | "assist_back_translate_ready"
  // Module 6: AI two-stage review (2 sub-features)
  | "ai_part1_linebreak"
  | "ai_part2_translation";

export type QaFixKind =
  | "replace_target_text"
  | "clear_target_formula"
  | "delete_empty_row"
  | "set_row_green"
  | "clear_row_green"
  | "set_target_god_style"
  | "set_target_normal_style";

export interface QaIssue {
  id: string;
  module: QaModuleId;
  ruleId: QaRuleId;
  severity: QaSeverity;
  /** 0-based index into sheet.rows; -1 for sheet-wide alerts */
  rowIndex: number;
  /** 1-based Excel/Sheet row number; 0 for sheet-wide alerts */
  excelRowNumber: number;
  /** Smart line ID, e.g. "21", "21-1", "全局" */
  smartLineId: string;
  title: string;
  detail: string;
  originalText?: string;
  suggestedText?: string;
  fixKind?: QaFixKind;
  /** Whether the user has checked/accepted applying this fix in replica output */
  acceptedFix?: boolean;
}

export interface QaOptions {
  // Module 1 (8)
  checkLengthAndAt: boolean;
  checkAtSyntax: boolean;
  checkAtBalance: boolean;
  checkPeriodBeforeAt: boolean;
  checkManualNewline: boolean;
  checkExtraSpaces: boolean;
  checkTargetFormula: boolean;
  checkEmptyRowsAndNoSub: boolean;
  // Module 2 (3)
  checkGreenHighlight: boolean;
  checkFontColorBold: boolean;
  checkRichTextAndBibleNotice: boolean;
  // Module 3 (3)
  checkNumbers: boolean;
  checkDuplicates: boolean;
  checkOriginalDiff: boolean;
  useAiForIntegrityDisambiguation: boolean;
  // Module 4 (3)
  checkLangPunctRegex: boolean;
  checkScriptQuoteOverrides: boolean;
  checkLangSpecialRules: boolean;
  // Module 5 (2)
  generatePinyinCol: boolean;
  generateAudioPinyin: boolean;
  insertBackTranslateCol: boolean;
  backTranslateTarget: "ZH" | "EN";
  // Module 6 (2)
  runAiPart1LineBreak: boolean;
  runAiPart2Translation: boolean;
  // Tuning
  excludeSubtitleLengthCheck: boolean;
  /** Ratio threshold where top/bottom disparity is flagged (default 3.0 -> < 1/3 triggers) */
  maxAtRatio: number;
}

export const DEFAULT_QA_OPTIONS: QaOptions = {
  checkLengthAndAt: true,
  checkAtSyntax: true,
  checkAtBalance: true,
  checkPeriodBeforeAt: true,
  checkManualNewline: true,
  checkExtraSpaces: true,
  checkTargetFormula: true,
  checkEmptyRowsAndNoSub: true,
  checkGreenHighlight: true,
  checkFontColorBold: true,
  checkRichTextAndBibleNotice: true,
  checkNumbers: true,
  checkDuplicates: true,
  checkOriginalDiff: true,
  useAiForIntegrityDisambiguation: false,
  checkLangPunctRegex: true,
  checkScriptQuoteOverrides: true,
  checkLangSpecialRules: true,
  generatePinyinCol: false,
  generateAudioPinyin: false,
  insertBackTranslateCol: false,
  backTranslateTarget: "ZH",
  runAiPart1LineBreak: false,
  runAiPart2Translation: false,
  excludeSubtitleLengthCheck: true,
  maxAtRatio: 3.0,
};

export interface RoleFlags {
  raw: string;
  isTitle: boolean;
  isCaption: boolean;
  isSubtitleAttr: boolean;
  isHymn: boolean;
  shouldBeGreen: boolean;
}

export interface QaAnalyzedRow {
  row: ImportedSubtitleRow;
  rowIndex: number;
  excelRowNumber: number;
  groupId: number;
  parentRowIndex: number;
  isContinuation: boolean;
  isCompletelyEmpty: boolean;
  smartLineId: string;
  normalizedLineId: string;
  character: string;
  effectiveCharacter: string;
  roleFlags: RoleFlags;
  chinese: string;
  english: string;
  target: string;
  audio: string;
  note: string;
  filter: string;
  effectiveFilter: string;
  targetFillRgb: string | null;
  targetFontRgb: string | null;
  targetBold: boolean;
  targetFormula: string | null;
  targetRichRuns: CellRichTextRun[] | null;
  englishFontRgb: string | null;
  englishBold: boolean;
  englishRichRuns: CellRichTextRun[] | null;
  chineseBold: boolean;
  parentEnglishFontRgb: string | null;
  parentEnglishBold: boolean;
  parentChineseBold: boolean;
  parentEnglishRichRuns: CellRichTextRun[] | null;
}

export interface QaRowGroup {
  groupId: number;
  smartBaseLineId: string;
  parentRow: QaAnalyzedRow;
  rows: QaAnalyzedRow[];
  combinedTargetNoAt: string;
  combinedTargetScreens: string[];
  chinese: string;
  english: string;
  effectiveCharacter: string;
  effectiveFilter: string;
}

export interface QaAssistColumns {
  /** Map from rowIndex -> generated phonetic/romanization string for target subtitle col */
  pinyinByRow: Record<number, string>;
  /** Optional map from rowIndex -> phonetic string for audio col */
  audioPinyinByRow?: Record<number, string>;
  /** Mode used to generate pinyin */
  pinyinEngine?: "local_deterministic" | "gemini_batch" | "none";
  /** Whether to insert GoogleTranslate formula col left of target col on writeback */
  insertBackTranslateCol: boolean;
  backTranslateTarget: "ZH" | "EN";
}

export interface QaSummaryStats {
  totalRows: number;
  checkedSubtitleRows: number;
  errorCount: number;
  warnCount: number;
  infoCount: number;
  fixableCount: number;
  byModule: Record<QaModuleId, number>;
}

export interface QaRunReport {
  sheetName: string;
  langSpec: LineBreakLanguageSpec;
  options: QaOptions;
  generatedAt: string;
  analyzedRows: QaAnalyzedRow[];
  groups: QaRowGroup[];
  issues: QaIssue[];
  assist: QaAssistColumns;
  stats: QaSummaryStats;
  /** Whether regex module was skipped because language is a ruler-mode script */
  regexSkippedRulerLang: boolean;
  /** Original script name if diff was performed */
  originalSheetName?: string;
}

export interface SubtitleLineBreakReadiness {
  isLikelyUnbroken: boolean;
  totalContentRows: number;
  atRowCount: number;
  continuationRowCount: number;
  overSingleNoAtCount: number;
  overDoubleNoAtCount: number;
  summary: string;
}

export interface QaBatchItem {
  id: string;
  masterExcelRow: number;
  label: string;
  category: string;
  langCode: string;
  langDetected: boolean;
  /** Optional pre-linebreak original script URL (e.g. col B 原底稿 or supply master col D) */
  originalUrl: string;
  /** Target line-broken subtitle script URL (e.g. col C 断行稿 or supply master col J) */
  subtitleUrl: string;
  status: "queued" | "running" | "checked" | "writing" | "written" | "skipped_unbroken" | "error";
  errorCount: number;
  warnCount: number;
  fixableCount: number;
  outputSheetUrl?: string;
  errorMessage?: string;
  report?: QaRunReport;
  workbookSheet?: ImportedSubtitleSheet;
  /** Cached visible tabs of the target Google spreadsheet so users can preview & switch tabs before checking */
  availableTabs?: Array<{ sheetId: number; title: string }>;
  selectedSheetId?: number;
  selectedSheetTitle?: string;
  /** Line-break readiness check of the currently loaded sheet (guards against running QA on unbroken raw scripts) */
  readiness?: SubtitleLineBreakReadiness;
  /** Cached pre-linebreak original sheet if loaded */
  originalSheet?: ImportedSubtitleSheet | null;
}
