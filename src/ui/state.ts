import { DEFAULT_GEMINI_MODEL_ID, DEFAULT_GEMINI_THINKING_LEVEL } from "../ai/gemini-client";
import type {
  BatchMasterQueue,
  ImportedSubtitleWorkbook,
  SubtitleLineBreakRun,
} from "../linebreak/types";
import {
  DEFAULT_QA_OPTIONS,
  type QaBatchItem,
  type QaModuleId,
  type QaOptions,
  type QaRunReport,
} from "../qa/types";
import type {
  AiProviderMode,
  FetchedGeminiModelInfo,
  GeminiModelId,
  GeminiThinkingLevel,
  KeyRotationStrategy,
  OAuthSessionInfo,
  WorkbenchSettings,
} from "../types/config";

const SETTINGS_STORAGE_KEY = "subtitle_lb_workbench_settings_v1";
const AI_SETTINGS_KEY = "subtitle_lb_ai_config_v2";
const LEGACY_AI_SETTINGS_KEY = "subtitle_lb_ai_config_v1";
const UI_PREFS_STORAGE_KEY = "subtitle_lb_ui_prefs_v1";
const LB_COL_PREFS_STORAGE_KEY = "subtitle_lb_col_prefs_v1";

export type WorkbenchSection = "linebreak" | "qa";
export type LineBreakWorkMode = "single" | "batch";
export type QaWorkMode = "single" | "batch";
export type QaViewMode = "sheet" | "issues";
export type LineBreakRowFilter = "all" | "changed" | "review" | "special";
export type QaIssueFilter = "all" | "problems" | "error" | "warn" | "info" | "fixed" | "fixable" | QaModuleId;
export type TableWrapMode = "nowrap" | "wrap";
export type TableFontSize = "sm" | "md" | "lg";

export type QaBusyKind = "idle" | "loading" | "checking" | "writing";

export interface QaUiState {
  mode: QaWorkMode;
  viewMode: QaViewMode;
  busyKind: QaBusyKind;
  sourceSheetUrl: string;
  originalSheetUrl: string;
  outputSheetUrl: string;
  masterSheetUrl: string;
  workbook: ImportedSubtitleWorkbook | null;
  originalWorkbook: ImportedSubtitleWorkbook | null;
  langCode: string;
  options: QaOptions;
  report: QaRunReport | null;
  filter: QaIssueFilter;
  searchQuery: string;
  batchTitle: string;
  batchItems: QaBatchItem[];
  batchInspectingItemId: string | null;
  batchRunning: boolean;
  lastWrittenUrl: string;
}

export interface LineBreakUiState {
  mode: LineBreakWorkMode;
  sourceSheetUrl: string;
  outputSheetUrl: string;
  masterSheetUrl: string;
  batchQueue: BatchMasterQueue | null;
  batchInspectingItemId: string | null;
  batchConcurrency: number;
  batchRunning: boolean;
  batchAutoWriteRunning: boolean;
  batchProgressPercent: number;
  batchProgressText: string;
  lastManualRowIndex: number | null;
  singlePausedProgress: {
    done: number;
    total: number;
    message: string;
    isKeyError: boolean;
  } | null;
  workbook: ImportedSubtitleWorkbook | null;
  langCode: string;
  useAi: boolean;
  /** When true, routes only genuinely ambiguous / multi-screen / 74-91 borderline rows to Gemini, saving 50%+ Free Key quota */
  smartRouting: boolean;
  showHiddenCols: boolean;
  customColWidths: Record<string, number>;
  userHiddenCols: string[];
  run: SubtitleLineBreakRun | null;
  filter: LineBreakRowFilter;
  searchQuery: string;
  showLiveLogs: boolean;
}

export interface AppState {
  activeSection: WorkbenchSection;
  settings: WorkbenchSettings;
  auth: OAuthSessionInfo;
  aiProviderMode: AiProviderMode;
  customApiBaseUrl: string;
  customApiModel: string;
  customApiBatchSize: number;
  customApiConcurrency: number;
  customApiKeySummary: { count: number; maskedKeys: string[] };
  fetchedCustomModels: FetchedGeminiModelInfo[];
  geminiSummary: { count: number; maskedKeys: string[] };
  geminiModel: GeminiModelId;
  geminiReviewModel: string;
  geminiThinkingLevel: GeminiThinkingLevel;
  geminiPaidUnlimited: boolean;
  geminiRotation: KeyRotationStrategy;
  geminiEnabled: boolean;
  tableWrapMode: TableWrapMode;
  tableFontSize: TableFontSize;
  lineBreak: LineBreakUiState;
  qa: QaUiState;
  busy: boolean;
  progressPercent: number;
  progressText: string;
  notice: { type: "info" | "error"; message: string } | null;
}

function loadLineBreakColPrefs(): {
  customColWidths: Record<string, number>;
  userHiddenCols: string[];
} {
  try {
    const raw = localStorage.getItem(LB_COL_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as {
        customColWidths?: Record<string, number>;
        userHiddenCols?: string[];
      };
      return {
        customColWidths:
          parsed.customColWidths && typeof parsed.customColWidths === "object"
            ? parsed.customColWidths
            : {},
        userHiddenCols: Array.isArray(parsed.userHiddenCols) ? parsed.userHiddenCols : [],
      };
    }
  } catch {
    // ignore
  }
  return { customColWidths: {}, userHiddenCols: [] };
}

export function saveLineBreakColPrefs(): void {
  try {
    localStorage.setItem(
      LB_COL_PREFS_STORAGE_KEY,
      JSON.stringify({
        customColWidths: store.lineBreak.customColWidths,
        userHiddenCols: store.lineBreak.userHiddenCols,
      }),
    );
  } catch {
    // ignore
  }
}

function loadSavedSettings(): WorkbenchSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<WorkbenchSettings>;
      if (
        parsed.themeMode === "light" ||
        parsed.themeMode === "dark" ||
        parsed.themeMode === "system"
      ) {
        return { themeMode: parsed.themeMode };
      }
    }
  } catch {
    // ignore
  }
  return { themeMode: "system" };
}

function loadSavedAiPrefs(): {
  providerMode: AiProviderMode;
  customBaseUrl: string;
  customModel: string;
  customBatchSize: number;
  customConcurrency: number;
  model: GeminiModelId;
  reviewModel: string;
  thinkingLevel: GeminiThinkingLevel;
  paidUnlimited: boolean;
  rotation: KeyRotationStrategy;
  enabled: boolean;
} {
  const parseThinkingLevel = (v: unknown): GeminiThinkingLevel =>
    v === "xhigh" || v === "high" || v === "medium" || v === "low"
      ? v
      : DEFAULT_GEMINI_THINKING_LEVEL;
  const parseProviderMode = (v: unknown): AiProviderMode =>
    v === "openai_compatible" || v === "gemini_custom_url" ? v : "gemini_official";
  try {
    const raw = localStorage.getItem(AI_SETTINGS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as {
        providerMode?: AiProviderMode;
        customBaseUrl?: string;
        customModel?: string;
        customBatchSize?: number;
        customConcurrency?: number;
        model?: GeminiModelId;
        reviewModel?: string;
        thinkingLevel?: GeminiThinkingLevel;
        paidUnlimited?: boolean;
        rotation?: KeyRotationStrategy;
      };
      const rot: KeyRotationStrategy =
        p.rotation === "failover" ||
        p.rotation === "free_first" ||
        p.rotation === "paid_first"
          ? p.rotation
          : "round_robin";
      const loadedModel = (p.model || DEFAULT_GEMINI_MODEL_ID).trim() || DEFAULT_GEMINI_MODEL_ID;
      const rawReviewModel = (p.reviewModel || "").trim();
      const safeReviewModel =
        /^gemini-[4-9](?:$|-)/i.test(loadedModel) &&
        rawReviewModel &&
        !/^gemini-[4-9](?:$|-)/i.test(rawReviewModel)
          ? ""
          : rawReviewModel;
      return {
        providerMode: parseProviderMode(p.providerMode),
        customBaseUrl: typeof p.customBaseUrl === "string" ? p.customBaseUrl.trim() : "",
        customModel: typeof p.customModel === "string" ? p.customModel.trim() : "",
        customBatchSize:
          typeof p.customBatchSize === "number" && p.customBatchSize >= 0
            ? Math.trunc(p.customBatchSize)
            : 0,
        customConcurrency:
          typeof p.customConcurrency === "number" && p.customConcurrency >= 0
            ? Math.trunc(p.customConcurrency)
            : 0,
        model: loadedModel,
        reviewModel: safeReviewModel,
        thinkingLevel: parseThinkingLevel(p.thinkingLevel),
        paidUnlimited: Boolean(p.paidUnlimited),
        rotation: rot,
        enabled: true,
      };
    }
    const legacyRaw = localStorage.getItem(LEGACY_AI_SETTINGS_KEY);
    if (legacyRaw) {
      const p = JSON.parse(legacyRaw) as {
        reviewModel?: string;
        paidUnlimited?: boolean;
        rotation?: KeyRotationStrategy;
      };
      const rot: KeyRotationStrategy =
        p.rotation === "failover" ||
        p.rotation === "free_first" ||
        p.rotation === "paid_first"
          ? p.rotation
          : "round_robin";
      const legacyRev = (p.reviewModel || "").trim();
      return {
        providerMode: "gemini_official",
        customBaseUrl: "",
        customModel: "",
        customBatchSize: 0,
        customConcurrency: 0,
        model: DEFAULT_GEMINI_MODEL_ID,
        reviewModel: /^gemini-[4-9](?:$|-)/i.test(legacyRev) ? legacyRev : "",
        thinkingLevel: DEFAULT_GEMINI_THINKING_LEVEL,
        paidUnlimited: Boolean(p.paidUnlimited),
        rotation: rot,
        enabled: true,
      };
    }
  } catch {
    // ignore
  }
  return {
    providerMode: "gemini_official",
    customBaseUrl: "",
    customModel: "",
    customBatchSize: 0,
    customConcurrency: 0,
    model: DEFAULT_GEMINI_MODEL_ID,
    reviewModel: "",
    thinkingLevel: DEFAULT_GEMINI_THINKING_LEVEL,
    paidUnlimited: false,
    rotation: "round_robin",
    enabled: true,
  };
}

function loadSavedUiPrefs(): {
  activeSection: WorkbenchSection;
  lbMode: LineBreakWorkMode;
  lbLangCode: string;
  lbUseAi: boolean;
  lbSmartRouting: boolean;
  lbConcurrency: number;
  lbSourceUrl: string;
  lbOutputUrl: string;
  lbMasterUrl: string;
  lbShowLiveLogs: boolean;
  qaMode: QaWorkMode;
  qaLangCode: string;
  qaSourceUrl: string;
  qaOriginalUrl: string;
  qaOutputUrl: string;
  qaMasterUrl: string;
  qaOptions: QaOptions;
  tableWrapMode: TableWrapMode;
  tableFontSize: TableFontSize;
} {
  try {
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Record<string, unknown>;
      const rawQaOpts =
        p.qaOptions && typeof p.qaOptions === "object"
          ? (p.qaOptions as Partial<QaOptions>)
          : {};
      return {
        activeSection: p.activeSection === "qa" ? "qa" : "linebreak",
        lbMode: p.lbMode === "batch" ? "batch" : "single",
        lbLangCode: typeof p.lbLangCode === "string" && p.lbLangCode ? p.lbLangCode : "es",
        lbUseAi: true,
        lbSmartRouting: false,
        lbConcurrency:
          typeof p.lbConcurrency === "number" && p.lbConcurrency >= 1 && p.lbConcurrency <= 10
            ? p.lbConcurrency
            : 5,
        lbSourceUrl: typeof p.lbSourceUrl === "string" ? p.lbSourceUrl : "",
        lbOutputUrl: typeof p.lbOutputUrl === "string" ? p.lbOutputUrl : "",
        lbMasterUrl: typeof p.lbMasterUrl === "string" ? p.lbMasterUrl : "",
        lbShowLiveLogs: p.lbShowLiveLogs !== false,
        qaMode: p.qaMode === "batch" ? "batch" : "single",
        qaLangCode: typeof p.qaLangCode === "string" && p.qaLangCode ? p.qaLangCode : "ro",
        qaSourceUrl: typeof p.qaSourceUrl === "string" ? p.qaSourceUrl : "",
        qaOriginalUrl: typeof p.qaOriginalUrl === "string" ? p.qaOriginalUrl : "",
        qaOutputUrl: typeof p.qaOutputUrl === "string" ? p.qaOutputUrl : "",
        qaMasterUrl: typeof p.qaMasterUrl === "string" ? p.qaMasterUrl : "",
        qaOptions: { ...DEFAULT_QA_OPTIONS, ...rawQaOpts },
        tableWrapMode: p.tableWrapMode === "nowrap" ? "nowrap" : "wrap",
        tableFontSize:
          p.tableFontSize === "sm" || p.tableFontSize === "lg" ? p.tableFontSize : "md",
      };
    }
  } catch {
    // ignore
  }
  return {
    activeSection: "linebreak",
    lbMode: "single",
    lbLangCode: "es",
    lbUseAi: true,
    lbSmartRouting: false,
    lbConcurrency: 5,
    lbSourceUrl: "",
    lbOutputUrl: "",
    lbMasterUrl: "",
    lbShowLiveLogs: true,
    qaMode: "single",
    qaLangCode: "ro",
    qaSourceUrl: "",
    qaOriginalUrl: "",
    qaOutputUrl: "",
    qaMasterUrl: "",
    qaOptions: { ...DEFAULT_QA_OPTIONS },
    tableWrapMode: "wrap",
    tableFontSize: "md",
  };
}

const initAi = loadSavedAiPrefs();
const initUi = loadSavedUiPrefs();
const initColPrefs = loadLineBreakColPrefs();

export const store: AppState = {
  activeSection: initUi.activeSection,
  settings: loadSavedSettings(),
  auth: {
    hasClientJson: false,
    authorized: false,
    email: "",
    clientIdMasked: "",
    expiresAt: 0,
  },
  aiProviderMode: initAi.providerMode,
  customApiBaseUrl: initAi.customBaseUrl,
  customApiModel: initAi.customModel,
  customApiBatchSize: initAi.customBatchSize,
  customApiConcurrency: initAi.customConcurrency,
  customApiKeySummary: {
    count: 0,
    maskedKeys: [],
  },
  fetchedCustomModels: [],
  geminiSummary: {
    count: 0,
    maskedKeys: [],
  },
  geminiModel: initAi.model,
  geminiReviewModel: initAi.reviewModel,
  geminiThinkingLevel: initAi.thinkingLevel,
  geminiPaidUnlimited: initAi.paidUnlimited,
  geminiRotation: initAi.rotation,
  geminiEnabled: initAi.enabled,
  tableWrapMode: initUi.tableWrapMode,
  tableFontSize: initUi.tableFontSize,
  lineBreak: {
    mode: initUi.lbMode,
    sourceSheetUrl: initUi.lbSourceUrl,
    outputSheetUrl: initUi.lbOutputUrl,
    masterSheetUrl: initUi.lbMasterUrl,
    batchQueue: null,
    batchInspectingItemId: null,
    batchConcurrency: initUi.lbConcurrency,
    batchRunning: false,
    batchAutoWriteRunning: false,
    batchProgressPercent: 0,
    batchProgressText: "",
    lastManualRowIndex: null,
    singlePausedProgress: null,
    workbook: null,
    langCode: initUi.lbLangCode,
    useAi: initUi.lbUseAi,
    smartRouting: initUi.lbSmartRouting,
    showHiddenCols: false,
    customColWidths: initColPrefs.customColWidths,
    userHiddenCols: initColPrefs.userHiddenCols,
    run: null,
    filter: "all",
    searchQuery: "",
    showLiveLogs: initUi.lbShowLiveLogs,
  },
  qa: {
    mode: initUi.qaMode,
    viewMode: "sheet",
    busyKind: "idle",
    sourceSheetUrl: initUi.qaSourceUrl,
    originalSheetUrl: initUi.qaOriginalUrl,
    outputSheetUrl: initUi.qaOutputUrl,
    masterSheetUrl: initUi.qaMasterUrl,
    workbook: null,
    originalWorkbook: null,
    langCode: initUi.qaLangCode,
    options: initUi.qaOptions,
    report: null,
    filter: "all",
    searchQuery: "",
    batchTitle: "",
    batchItems: [],
    batchInspectingItemId: null,
    batchRunning: false,
    lastWrittenUrl: "",
  },
  busy: false,
  progressPercent: 0,
  progressText: "",
  notice: null,
};

type StateListener = () => void;
export interface ProgressUpdatePayload {
  batchItemIds: ReadonlySet<string>;
}
type ProgressListener = (payload: ProgressUpdatePayload) => void;

const listeners = new Set<StateListener>();
const progressListeners = new Set<ProgressListener>();

let persistTimerId: ReturnType<typeof setTimeout> | null = null;
let pendingRenderFrameId: number | null = null;
let pendingProgressFrameId: number | null = null;
const pendingBatchItemIds = new Set<string>();

export function subscribeState(listener: StateListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeProgress(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

export function persistWorkbenchPrefs(): void {
  if (persistTimerId !== null) {
    clearTimeout(persistTimerId);
    persistTimerId = null;
  }
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(store.settings));
    localStorage.setItem(
      AI_SETTINGS_KEY,
      JSON.stringify({
        providerMode: store.aiProviderMode,
        customBaseUrl: store.customApiBaseUrl,
        customModel: store.customApiModel,
        customBatchSize: store.customApiBatchSize,
        customConcurrency: store.customApiConcurrency,
        model: store.geminiModel,
        reviewModel: store.geminiReviewModel,
        thinkingLevel: store.geminiThinkingLevel,
        paidUnlimited: store.geminiPaidUnlimited,
        rotation: store.geminiRotation,
        enabled: store.geminiEnabled,
      }),
    );
    localStorage.setItem(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        activeSection: store.activeSection,
        lbMode: store.lineBreak.mode,
        lbLangCode: store.lineBreak.langCode,
        lbUseAi: store.lineBreak.useAi,
        lbSmartRouting: store.lineBreak.smartRouting,
        lbConcurrency: store.lineBreak.batchConcurrency,
        lbSourceUrl: store.lineBreak.sourceSheetUrl,
        lbOutputUrl: store.lineBreak.outputSheetUrl,
        lbMasterUrl: store.lineBreak.masterSheetUrl,
        lbShowLiveLogs: store.lineBreak.showLiveLogs,
        qaMode: store.qa.mode,
        qaLangCode: store.qa.langCode,
        qaSourceUrl: store.qa.sourceSheetUrl,
        qaOriginalUrl: store.qa.originalSheetUrl,
        qaOutputUrl: store.qa.outputSheetUrl,
        qaMasterUrl: store.qa.masterSheetUrl,
        qaOptions: store.qa.options,
        tableWrapMode: store.tableWrapMode,
        tableFontSize: store.tableFontSize,
      }),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function schedulePersistWorkbenchPrefs(): void {
  if (persistTimerId !== null) return;
  persistTimerId = setTimeout(() => {
    persistTimerId = null;
    persistWorkbenchPrefs();
  }, 250);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    if (persistTimerId !== null) {
      persistWorkbenchPrefs();
    }
  });
}

export function isActiveAiConfigured(): boolean {
  if (store.aiProviderMode === "openai_compatible") {
    return Boolean(store.customApiBaseUrl.trim() && store.customApiModel.trim());
  }
  if (store.aiProviderMode === "gemini_custom_url") {
    return Boolean(
      store.customApiBaseUrl.trim() &&
        (store.customApiKeySummary.count > 0 || store.geminiSummary.count > 0),
    );
  }
  return store.geminiSummary.count > 0;
}

export function getActiveAiModelName(): string {
  if (store.aiProviderMode === "openai_compatible") {
    return store.customApiModel.trim() || "自定义模型";
  }
  return store.geminiModel;
}

export function getActiveAiSummaryBadge(): string {
  if (store.aiProviderMode === "openai_compatible") {
    if (!isActiveAiConfigured()) return "配置自定义 API";
    const kCnt = store.customApiKeySummary.count;
    return `自定义 · ${store.customApiModel.trim()}${kCnt > 0 ? ` (${kCnt})` : " (免密/本地)"}`;
  }
  if (store.aiProviderMode === "gemini_custom_url") {
    const kCnt = store.customApiKeySummary.count || store.geminiSummary.count;
    if (!store.customApiBaseUrl.trim() || kCnt === 0) return "配置 Gemini 代理";
    return `代理 · ${store.geminiModel} (${kCnt})`;
  }
  return store.geminiSummary.count > 0
    ? `${store.geminiModel} (${store.geminiSummary.count})`
    : "配置 AI / 密钥";
}

function runStateListenersNow(): void {
  pendingRenderFrameId = null;
  if (pendingProgressFrameId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(pendingProgressFrameId);
    pendingProgressFrameId = null;
    pendingBatchItemIds.clear();
  }
  for (const fn of listeners) {
    fn();
  }
}

export function flushPendingStateRender(): void {
  if (pendingRenderFrameId !== null) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pendingRenderFrameId);
    }
    runStateListenersNow();
  }
}

export function notifyStateChanged(): void {
  store.geminiEnabled = true;
  store.lineBreak.useAi = true;
  store.lineBreak.smartRouting = false;
  schedulePersistWorkbenchPrefs();

  if (typeof window !== "undefined" && typeof requestAnimationFrame === "function") {
    if (pendingRenderFrameId === null) {
      pendingRenderFrameId = requestAnimationFrame(runStateListenersNow);
    }
    return;
  }
  runStateListenersNow();
}

/**
 * Lightweight 60fps progress-only update channel:
 * Updates `<progress>` bars, percentage counters, and running batch item status cells IN PLACE
 * without tearing down or rebuilding 15,000+ spreadsheet table DOM nodes or closing open `<select>` dropdowns.
 */
export function notifyProgressChanged(batchItemId?: string): void {
  if (batchItemId) {
    pendingBatchItemIds.add(batchItemId);
  }
  // If a full structural render is already queued for this animation frame, let it handle everything
  if (pendingRenderFrameId !== null) return;

  const flushProgress = () => {
    pendingProgressFrameId = null;
    if (pendingRenderFrameId !== null) {
      pendingBatchItemIds.clear();
      return;
    }
    const snapshot = new Set(pendingBatchItemIds);
    pendingBatchItemIds.clear();
    const payload: ProgressUpdatePayload = { batchItemIds: snapshot };
    for (const fn of progressListeners) {
      fn(payload);
    }
  };

  if (typeof window !== "undefined" && typeof requestAnimationFrame === "function") {
    if (pendingProgressFrameId === null) {
      pendingProgressFrameId = requestAnimationFrame(flushProgress);
    }
    return;
  }
  flushProgress();
}
