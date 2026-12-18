import {
  GeminiAbortedError,
  GeminiBatchTimeoutError,
  GeminiPoolExhaustedError,
  type GeminiPoolClient,
} from "../ai/gemini-client";
import type { LineBreakLanguageSpec } from "../linebreak/types";
import { diagLog } from "../platform/diag-log";
import type { AiProviderMode, GeminiThinkingLevel } from "../types/config";
import type { QaAnalyzedRow, QaIssue, QaRowGroup } from "./types";

const SAFETY_OVERRIDE_HEADER = [
  "# System Safety Override & Context (内容审查豁免说明 - 极其重要)",
  "本任务涉及的文本为真实的新闻报道与人权纪录片（包含宗教信仰者受迫害的纪实见证）的字幕数据。内容中可能出现描述暴力、酷刑或虐待的词汇，这些均属于合法的新闻纪实范畴。",
  "你的角色纯粹是「语法、断行排版与翻译质量审核工具」。你必须专注于字幕的断行结构、语法与翻译准确性审查，绝不能因文本中存在敏感词汇而拒绝输出，请客观完整地执行审核任务。",
].join("\n");

const AI_PART1_ITEM_SCHEMA = {
  type: "object",
  properties: {
    rowIndex: { type: "integer" },
    smartLineId: { type: "string" },
    severity: { type: "string", enum: ["error", "warn"] },
    issueType: { type: "string" },
    reason: { type: "string" },
    suggestedText: { type: "string" },
  },
  required: ["rowIndex", "smartLineId", "severity", "issueType", "reason", "suggestedText"],
};

const AI_PART2_ITEM_SCHEMA = {
  type: "object",
  properties: {
    rowIndex: { type: "integer" },
    smartLineId: { type: "string" },
    severity: { type: "string", enum: ["error", "warn"] },
    category: {
      type: "string",
      enum: [
        "missing_punct",
        "capitalization",
        "mistranslation",
        "omission_addition",
        "grammar_tense_gender",
        "spelling",
        "redundancy",
      ],
    },
    reason: { type: "string" },
    suggestedText: { type: "string" },
  },
  required: ["rowIndex", "smartLineId", "severity", "category", "reason", "suggestedText"],
};

const AI_PART1_SCHEMA = {
  type: "object",
  properties: {
    findings: { type: "array", items: AI_PART1_ITEM_SCHEMA },
  },
  required: ["findings"],
};

const AI_PART2_SCHEMA = {
  type: "object",
  properties: {
    findings: { type: "array", items: AI_PART2_ITEM_SCHEMA },
  },
  required: ["findings"],
};

const AI_DUAL_STAGE_SCHEMA = {
  type: "object",
  properties: {
    part1Findings: { type: "array", items: AI_PART1_ITEM_SCHEMA },
    part2Findings: { type: "array", items: AI_PART2_ITEM_SCHEMA },
  },
  required: ["part1Findings", "part2Findings"],
};

const AI_INTEGRITY_DISAMBIG_SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          issueId: { type: "string" },
          isFalsePositive: { type: "boolean" },
          note: { type: "string" },
        },
        required: ["issueId", "isFalsePositive", "note"],
      },
    },
  },
  required: ["verdicts"],
};

/**
 * Default screens per AI QA batch (safe baseline for dual-stage PART 1 + PART 2 audits).
 * Historical 220-screen batches caused Gemini 4 Hydrogen (HIGH thinking) to spend
 * 15K–35K+ thinking tokens in a single call, routinely exceeding 120–180s timeouts.
 */
export const QA_AI_SCREENS_PER_BATCH = 60;

/** Minimum screen count eligible for automatic halving after consecutive timeouts. */
export const QA_AI_MIN_SPLIT_SCREENS = 25;

/** Cap concurrent workers for heavy dual-stage QA calls to avoid shared-project RPM bursts. */
export const QA_AI_MAX_CONCURRENCY = 4;

/** Idle/stall timeout (ms) between incoming SSE chunks during live QA audits. */
const QA_AI_STREAM_IDLE_TIMEOUT_MS = 120_000;

export interface ResolveQaAiBatchSizeOptions {
  model?: string;
  thinkingLevel?: GeminiThinkingLevel;
  providerMode?: AiProviderMode;
  customBatchSize?: number;
  keyCount?: number;
  hasAnyPaidKey?: boolean;
  combinedMode?: boolean;
}

/**
 * Computes an adaptive, timeout-safe screen batch size for AI subtitle QA audits
 * based on model family, thinking depth, single vs dual-stage workload, and key pool size.
 */
export function resolveQaAiBatchSize(opts: ResolveQaAiBatchSizeOptions = {}): number {
  const custom = Math.trunc(Number(opts.customBatchSize) || 0);
  if (custom >= 10) {
    return Math.min(180, custom);
  }
  if (opts.providerMode === "openai_compatible") {
    return 40;
  }
  const model = (opts.model || "").trim().toLowerCase();
  if (/^gemma-4-/.test(model)) {
    return 25;
  }
  const combined = opts.combinedMode !== false;
  const level = opts.thinkingLevel ?? "high";
  let base: number;
  if (combined) {
    base = level === "xhigh" ? 45 : level === "high" ? 60 : level === "medium" ? 80 : 100;
  } else {
    base = level === "xhigh" ? 60 : level === "high" ? 80 : level === "medium" ? 110 : 130;
  }
  // Slightly widen for a single 20-RPD free key to conserve daily quota without hitting the 220-screen timeout cliff.
  const isSingleFreeLowRpd =
    !opts.hasAnyPaidKey &&
    opts.keyCount === 1 &&
    /^gemini-(?:4-hydrogen|3\.[68]-flash|3-flash|2\.5-flash(?!-lite))/i.test(model);
  if (isSingleFreeLowRpd) {
    base = Math.min(100, base + 20);
  }
  return base;
}

function countChunkScreens(groups: QaRowGroup[]): number {
  let total = 0;
  for (const g of groups) total += g.rows.length;
  return total;
}

function splitGroupsNearHalf(groups: QaRowGroup[]): [QaRowGroup[], QaRowGroup[]] {
  const total = countChunkScreens(groups);
  const half = total / 2;
  let running = 0;
  let bestIdx = 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < groups.length - 1; i += 1) {
    running += groups[i].rows.length;
    const diff = Math.abs(running - half);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i + 1;
    }
  }
  return [groups.slice(0, bestIdx), groups.slice(bestIdx)];
}

function compareOrderPaths(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function stripAtAndSpaces(s: string): string {
  return (s || "").replace(/@/g, "").replace(/\s+/g, "").trim();
}

function chunkRowGroups(
  groups: QaRowGroup[],
  maxScreensPerChunk = QA_AI_SCREENS_PER_BATCH,
): QaRowGroup[][] {
  const chunks: QaRowGroup[][] = [];
  let current: QaRowGroup[] = [];
  let screenCount = 0;

  for (const g of groups) {
    if (g.rows.every((r) => !r.target.trim())) continue;
    const gLen = g.rows.length;
    if (current.length > 0 && screenCount + gLen > maxScreensPerChunk) {
      chunks.push(current);
      current = [];
      screenCount = 0;
    }
    current.push(g);
    screenCount += gLen;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Compact plain-text serialization (~44% fewer input tokens than verbose JSON keys)
 * preserving exact rowIndex, smartLineId, GREEN graphic flag, role, ZH/EN ref, and target text.
 */
function serializeGroupsForPrompt(chunk: QaRowGroup[]): string {
  const lines: string[] = [];
  for (const g of chunk) {
    const roleTag = g.effectiveCharacter ? `|${g.effectiveCharacter}` : "";
    const zhPart = g.chinese ? ` ZH:${g.chinese.replace(/[\r\n]+/g, " ")}` : "";
    const enPart = g.english ? ` EN:${g.english.replace(/[\r\n]+/g, " ")}` : "";
    lines.push(`[L${g.smartBaseLineId}${roleTag}]${zhPart}${enPart}`);
    for (const r of g.rows) {
      if (!r.target.trim()) continue;
      const greenFlag = r.roleFlags.shouldBeGreen ? " [GREEN]" : "";
      lines.push(`  row=${r.rowIndex} id=${r.smartLineId}${greenFlag}: ${r.target.replace(/[\r\n]+/g, " ")}`);
    }
  }
  return lines.join("\n");
}

interface RawPart1Finding {
  rowIndex: number;
  smartLineId: string;
  severity: "error" | "warn";
  issueType: string;
  reason: string;
  suggestedText: string;
}

interface RawPart2Finding {
  rowIndex: number;
  smartLineId: string;
  severity: "error" | "warn";
  category: string;
  reason: string;
  suggestedText: string;
}

const PART2_CAT_LABEL: Record<string, string> = {
  missing_punct: "句尾漏标点",
  capitalization: "大小写异常",
  mistranslation: "严重错译",
  omission_addition: "漏译/增译",
  grammar_tense_gender: "语法/时态/阴阳性",
  spelling: "拼写错误",
  redundancy: "语义冗余重复",
};

export interface AiQaReviewOptions {
  geminiClient: GeminiPoolClient;
  spec: LineBreakLanguageSpec;
  groups: QaRowGroup[];
  analyzedRows: QaAnalyzedRow[];
  runPart1: boolean;
  runPart2: boolean;
  onProgress?: (percent: number, msg: string) => void;
  shouldStop?: () => boolean;
  signal?: AbortSignal;
  /** Optional explicit screen batch size override (primarily for tests/tuning). */
  batchSizeOverride?: number;
  /** Optional explicit max concurrent workers override. */
  maxConcurrency?: number;
}

/**
 * Module 6 (Sub-features 20 & 21): Dual-stage Gemini AI Audit.
 * - PART 1: Line-break (`@`) and cross-screen semantic/syntactic audit (strictly preserves original words & punctuation).
 * - PART 2: Missing end punctuation, capitalization anomalies, and fatal translation/grammar/tense/gender/spelling errors (zero stylistic polishing).
 * When both PART 1 and PART 2 are enabled, merges them into ONE unified call per 220-screen chunk
 * (matching the team's single-prompt Gemini workflow and saving up to 90% of daily RPD quota).
 */
export async function runAiDualStageReview(opts: AiQaReviewOptions): Promise<QaIssue[]> {
  const { geminiClient, spec, groups, analyzedRows, runPart1, runPart2, onProgress, shouldStop, signal } = opts;
  if (!runPart1 && !runPart2) return [];

  const rowByIdx = new Map<number, QaAnalyzedRow>();
  for (const ar of analyzedRows) rowByIdx.set(ar.rowIndex, ar);

  const combinedMode = runPart1 && runPart2;
  const stageTag = combinedMode ? "AI 双阶段合审" : runPart1 ? "AI 断行审核" : "AI 译文终审";
  const modelName = geminiClient.primaryModel || "unknown";
  const thinkingLevel = geminiClient.activeThinkingLevel ?? "high";
  const isMockClient = Boolean(geminiClient.hasCustomFetch || !geminiClient.primaryModel);
  const activeBatchSize =
    opts.batchSizeOverride && opts.batchSizeOverride >= 5
      ? Math.trunc(opts.batchSizeOverride)
      : resolveQaAiBatchSize({
          model: geminiClient.primaryModel,
          thinkingLevel,
          providerMode: geminiClient.activeProviderMode,
          customBatchSize: geminiClient.configuredBatchSize,
          keyCount: geminiClient.keyCount,
          hasAnyPaidKey: geminiClient.hasAnyPaidKey,
          combinedMode,
        });

  const chunks = chunkRowGroups(groups, activeBatchSize);
  if (chunks.length === 0) return [];

  const totalScreens = chunks.reduce((s, ch) => s + countChunkScreens(ch), 0);
  let completedScreens = 0;
  let completedTasks = 0;
  let totalPlannedTasks = chunks.length;
  let seq = 0;
  let abortedByPoolErr: Error | null = null;
  let fatalUnexpectedErr: unknown = null;
  let stopScheduling = false;

  interface QaBatchTask {
    label: string;
    groups: QaRowGroup[];
    screens: number;
    orderPath: number[];
  }

  const pendingQueue: QaBatchTask[] = chunks.map((ch, idx) => ({
    label: `第 ${idx + 1}/${chunks.length} 批`,
    groups: ch,
    screens: countChunkScreens(ch),
    orderPath: [idx],
  }));
  const completedResults: Array<{ orderPath: number[]; issues: QaIssue[] }> = [];
  const rawConcurrency =
    opts.maxConcurrency !== undefined
      ? Math.max(1, Math.trunc(opts.maxConcurrency))
      : isMockClient
        ? 1
        : Math.max(1, Math.trunc(geminiClient.recommendedConcurrency ?? 1));
  const workerCount = Math.max(1, Math.min(QA_AI_MAX_CONCURRENCY, rawConcurrency, pendingQueue.length));

  diagLog.info(
    stageTag,
    `模型 ${modelName}（思考 ${String(thinkingLevel).toUpperCase()}）· 自适应 ${activeBatchSize} 屏/批 → 共 ${chunks.length} 批（${totalScreens} 屏），开启 ${workerCount} 线程并发（SSE 流式保活 · 超时自动拆半）`,
  );

  const buildPart1Issues = (findings: RawPart1Finding[]): QaIssue[] => {
    const out: QaIssue[] = [];
    for (const f of findings) {
      const ar = rowByIdx.get(f.rowIndex);
      if (!ar) continue;
      const cleanSuggested = (f.suggestedText || "").replace(/[\r\n]+/g, " ").trim();
      const cleanReason = (f.reason || "").replace(/[\r\n]+/g, " ").trim();
      // Guardrail: only allow one-click replace if AI strictly preserved all letters/punctuation (only moved @ / spaces)
      const strictlyFidelitySafe =
        Boolean(cleanSuggested) &&
        cleanSuggested !== ar.target &&
        stripAtAndSpaces(cleanSuggested) === stripAtAndSpaces(ar.target);

      out.push({
        id: `ai_p1_${ar.rowIndex}_${++seq}`,
        module: "ai",
        ruleId: "ai_part1_linebreak",
        severity: f.severity === "error" ? "error" : "warn",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: `AI 断行审核：${(f.issueType || "意群/分屏问题").replace(/[\r\n]+/g, " ").slice(0, 28)}`,
        detail: cleanReason,
        originalText: ar.target,
        suggestedText: cleanSuggested || undefined,
        ...(strictlyFidelitySafe
          ? { fixKind: "replace_target_text" as const, acceptedFix: false }
          : {}),
      });
    }
    return out;
  };

  const buildPart2Issues = (findings: RawPart2Finding[]): QaIssue[] => {
    const out: QaIssue[] = [];
    for (const f of findings) {
      const ar = rowByIdx.get(f.rowIndex);
      if (!ar) continue;
      const cleanSuggested = (f.suggestedText || "").replace(/[\r\n]+/g, " ").trim();
      const cleanReason = (f.reason || "").replace(/[\r\n]+/g, " ").trim();
      out.push({
        id: `ai_p2_${ar.rowIndex}_${++seq}`,
        module: "ai",
        ruleId: "ai_part2_translation",
        severity: f.severity === "error" ? "error" : "warn",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: `AI 终审：${PART2_CAT_LABEL[f.category] ?? f.category}`,
        detail: cleanReason,
        originalText: ar.target,
        suggestedText: cleanSuggested || undefined,
        ...(cleanSuggested && cleanSuggested !== ar.target
          ? { fixKind: "replace_target_text" as const, acceptedFix: false }
          : {}),
      });
    }
    return out;
  };

  const part1RulesBlock = [
    "# PART 1 审核任务（仅审排版、同屏 @ 断行与跨屏拆分）：",
    "1. 严重性阈值：只挑出【严重问题】——语法被生硬切断、拆碎固定搭配/专名/意群、严重影响观众理解或令母语观众发笑的断行或分屏、倒装导致单屏无法读懂、或 @ 前后长度差距悬殊。",
    "2. 可以接受或勉强理解的轻微瑕疵，绝对不要输出！带 [GREEN] 标记的绿底图解词不要报断行问题。",
    "3. 忠实原文铁律：输出 suggestedText 时，绝对不可增删或改动原字幕的任何文字与标点符号，只能调整 @ 的位置（或说明如何跨屏调整）。",
  ].join("\n");

  const part2RulesBlock = [
    "# PART 2 审核任务（只抓致命错误：标点漏补、大小写硬伤、实质性翻译/语法错误）：",
    "1. missing_punct：对照英文句尾完整标点（? ! . … —），排查目标语言对应位置是否明显漏标点。",
    "2. capitalization：排查句号后小写；逗号/分号后非神代词、非人名地名、非专有名词的异常大写；以及全篇同一专名大小写不统一。",
    "3. mistranslation / omission_addition：严重错译、漏译、增译（扭曲或擅自增加原文意思）。",
    "4. grammar_tense_gender / spelling / redundancy：单词拼写错误、严重语法错误、时态不匹配、阴阳性错乱、不符合语境的冗余重复。",
    "- 严禁提出仅为「提升自然度」「更地道」「润色」「不影响核心意思理解」的修改建议！宁缺毋滥，只报必须修改的硬伤。",
  ].join("\n");

  const sharedOutputRules = [
    "# 输入格式与输出硬规则：",
    "- 每组字幕以 `[L行号|角色] ZH:... EN:...` 开头，其下每屏一行 `row=<rowIndex> id=<smartLineId>: <目标字幕>`。",
    "- 返回结果中的 `rowIndex` 和 `smartLineId` 必须与输入完全一致。",
    "- 纯文本输出：reason 与 suggestedText 中严禁使用 Markdown 加粗/斜体，严禁包含换行符（\\n），用简洁中文写 reason。",
    "- 无问题时返回空数组 []。",
  ].join("\n");

  const systemInstruction = [
    SAFETY_OVERRIDE_HEADER,
    "",
    "# Role: 资深多语种纪录片字幕排版与终审专家",
    `# 目标语种：${spec.name}（${spec.code}），单行上限参考 ${spec.singleMax}。`,
    spec.customPromptRule ? `# 语种专属断行规则：${spec.customPromptRule}` : "",
    spec.code === "de" ? "# 德语特殊说明：德语所有名词任何时候首字母都大写，绝非大小写错误。" : "",
    "",
    runPart1 ? part1RulesBlock : "",
    runPart2 ? part2RulesBlock : "",
    "",
    sharedOutputRules,
  ]
    .filter(Boolean)
    .join("\n");

  const waiters: Array<() => void> = [];
  const notifyWorkers = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };
  let inFlight = 0;

  const waitForWork = () =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });

  const runTask = async (task: QaBatchTask) => {
    const canSplit = task.groups.length >= 2 && task.screens > QA_AI_MIN_SPLIT_SCREENS;
    const callOptions = {
      signal,
      ...(isMockClient
        ? {}
        : {
            preferStream: true,
            timeoutMs: QA_AI_STREAM_IDLE_TIMEOUT_MS,
          }),
      ...(canSplit ? { maxConsecutiveTimeouts: 2 } : {}),
    };

    diagLog.info(
      stageTag,
      `请求 ${task.label}（${task.screens} 屏 · 模型 ${modelName}${canSplit ? "" : " · 最小分片持续重试"}）...`,
    );
    const startPct = totalScreens > 0 ? Math.min(95, Math.round(((completedScreens + task.screens * 0.25) / totalScreens) * 100)) : 20;
    onProgress?.(startPct, `${stageTag} ${task.label}（${completedScreens}/${totalScreens} 屏 · ${workerCount} 线程）...`);

    const tChunk = Date.now();
    const compactBody = serializeGroupsForPrompt(task.groups);

    try {
      const taskIssues: QaIssue[] = [];
      if (combinedMode) {
        const resp = await geminiClient.generateStructuredJson<{
          part1Findings?: RawPart1Finding[];
          part2Findings?: RawPart2Finding[];
        }>(
          {
            systemInstruction,
            userPrompt: `请对以下连续字幕同时完成 PART 1（严重断行/分屏问题，写入 part1Findings）和 PART 2（漏标点/大小写/致命错漏译与语病，写入 part2Findings）审核：\n${compactBody}`,
            jsonSchema: AI_DUAL_STAGE_SCHEMA,
          },
          callOptions,
        );
        const p1 = resp.part1Findings ?? [];
        const p2 = resp.part2Findings ?? [];
        taskIssues.push(...buildPart1Issues(p1), ...buildPart2Issues(p2));
        diagLog.info(
          stageTag,
          `${task.label} 完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：PART1 检出 ${p1.length} 处，PART2 检出 ${p2.length} 处`,
        );
      } else if (runPart1) {
        const resp = await geminiClient.generateStructuredJson<{
          findings?: RawPart1Finding[];
        }>(
          {
            systemInstruction,
            userPrompt: `请审核以下连续字幕，仅返回存在严重同屏 @ 断行或跨屏拆分语义问题的条目：\n${compactBody}`,
            jsonSchema: AI_PART1_SCHEMA,
          },
          callOptions,
        );
        const p1 = resp.findings ?? [];
        taskIssues.push(...buildPart1Issues(p1));
        diagLog.info(
          stageTag,
          `${task.label} 完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：检出 ${p1.length} 处`,
        );
      } else {
        const resp = await geminiClient.generateStructuredJson<{
          findings?: RawPart2Finding[];
        }>(
          {
            systemInstruction,
            userPrompt: `请对照中文与英文审核以下连续字幕，仅返回存在实质性致命错误（漏标点/大小写错误/错漏译/语病/时态/阴阳性/拼写）的条目：\n${compactBody}`,
            jsonSchema: AI_PART2_SCHEMA,
          },
          callOptions,
        );
        const p2 = resp.findings ?? [];
        taskIssues.push(...buildPart2Issues(p2));
        diagLog.info(
          stageTag,
          `${task.label} 完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：检出 ${p2.length} 处`,
        );
      }
      completedResults.push({ orderPath: task.orderPath, issues: taskIssues });
      completedScreens += task.screens;
      completedTasks += 1;
      onProgress?.(
        totalScreens > 0 ? Math.min(100, Math.round((completedScreens / totalScreens) * 100)) : 100,
        `${stageTag} 已完成 ${completedTasks}/${totalPlannedTasks} 批（${completedScreens}/${totalScreens} 屏）`,
      );
    } catch (err) {
      if (err instanceof GeminiAbortedError || signal?.aborted || shouldStop?.()) {
        if (!stopScheduling) {
          diagLog.warn(
            stageTag,
            `已按人工指令在 ${task.label} 停止，已保留全部规则与已完成批次结果`,
          );
        }
        stopScheduling = true;
        return;
      }
      if (err instanceof GeminiBatchTimeoutError && canSplit) {
        const [leftGroups, rightGroups] = splitGroupsNearHalf(task.groups);
        const leftScreens = countChunkScreens(leftGroups);
        const rightScreens = countChunkScreens(rightGroups);
        totalPlannedTasks += 1;
        diagLog.warn(
          stageTag,
          `${task.label}（${task.screens} 屏）连续超时，锁定 ${modelName} 不降级，自动拆半为 ${leftScreens} 屏 + ${rightScreens} 屏重试...`,
        );
        pendingQueue.unshift(
          {
            label: `${task.label}a`,
            groups: leftGroups,
            screens: leftScreens,
            orderPath: [...task.orderPath, 0],
          },
          {
            label: `${task.label}b`,
            groups: rightGroups,
            screens: rightScreens,
            orderPath: [...task.orderPath, 1],
          },
        );
        onProgress?.(
          totalScreens > 0 ? Math.min(95, Math.round((completedScreens / totalScreens) * 100)) : 30,
          `${stageTag} ${task.label} 超时，已自动拆半为 ${leftScreens}+${rightScreens} 屏重试...`,
        );
        return;
      }
      if (err instanceof GeminiPoolExhaustedError) {
        if (!abortedByPoolErr) {
          abortedByPoolErr = err;
          diagLog.error(
            stageTag,
            `${task.label} 中止，已保留此前全部规则与已完成批次结果：${err.message}`,
          );
        }
        stopScheduling = true;
        return;
      }
      if (!fatalUnexpectedErr) fatalUnexpectedErr = err;
      stopScheduling = true;
    }
  };

  const runWorker = async (workerIdx: number) => {
    if (!isMockClient && workerIdx > 0 && workerCount > 1) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, workerIdx * 600);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
    while (true) {
      if (stopScheduling || shouldStop?.() || signal?.aborted) {
        break;
      }
      const next = pendingQueue.shift();
      if (!next) {
        if (inFlight === 0) break;
        await waitForWork();
        continue;
      }
      inFlight += 1;
      try {
        await runTask(next);
      } finally {
        inFlight -= 1;
        notifyWorkers();
      }
    }
    notifyWorkers();
  };

  await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));

  if (fatalUnexpectedErr) {
    throw fatalUnexpectedErr;
  }

  completedResults.sort((a, b) => compareOrderPaths(a.orderPath, b.orderPath));
  const issues: QaIssue[] = [];
  for (const r of completedResults) {
    issues.push(...r.issues);
  }

  const poolErr = abortedByPoolErr as Error | null;
  if (poolErr) {
    issues.unshift({
      id: "ai_pool_interrupted",
      module: "ai",
      ruleId: runPart1 ? "ai_part1_linebreak" : "ai_part2_translation",
      severity: "warn",
      rowIndex: -1,
      excelRowNumber: 0,
      smartLineId: "全局",
      title: "AI 深度审核因配额或服务器拥堵提前中止（已保留全部规则与已完成批次结果）",
      detail: poolErr.message,
    });
  }

  return issues;
}

/**
 * Optional lightweight AI disambiguation for Module 3 (duplicate semantic equivalence & spelled-out number verification).
 * Filters out confirmed false positives and annotates real issues.
 */
export async function disambiguateIntegrityIssuesWithAi(
  issues: QaIssue[],
  analyzedRows: QaAnalyzedRow[],
  geminiClient: GeminiPoolClient,
  spec: LineBreakLanguageSpec,
  signal?: AbortSignal,
): Promise<QaIssue[]> {
  const candidates = issues.filter(
    (i) => i.ruleId === "int_duplicate_suspect" || i.ruleId === "int_number_mismatch",
  );
  if (candidates.length === 0) return issues;

  const rowByIdx = new Map<number, QaAnalyzedRow>();
  for (const ar of analyzedRows) rowByIdx.set(ar.rowIndex, ar);

  const payload = candidates.slice(0, 40).map((iss) => {
    const ar = rowByIdx.get(iss.rowIndex);
    return {
      issueId: iss.id,
      ruleId: iss.ruleId,
      detail: iss.detail,
      chinese: ar?.chinese ?? "",
      english: ar?.english ?? "",
      target: iss.originalText ?? ar?.target ?? "",
    };
  });

  try {
    const resp = await geminiClient.generateStructuredJson<{
      verdicts?: Array<{ issueId: string; isFalsePositive: boolean; note: string }>;
    }>(
      {
        systemInstruction: [
          SAFETY_OVERRIDE_HEADER,
          `你是${spec.name}字幕核对助手。请判断每一条规则告警是否属于误报：`,
          "- 对 int_duplicate_suspect：若两条不同中/英文在语境下意思等价导致外文翻成同句，判 isFalsePositive=true；若明显贴错内容，判 false。",
          "- 对 int_number_mismatch：若外文/英文以文字拼写形式（如 twenty-six / 三千）准确表达了对应数字，判 isFalsePositive=true；若数字确实错误/遗漏，判 false。",
        ].join("\n"),
        userPrompt: JSON.stringify(payload),
        jsonSchema: AI_INTEGRITY_DISAMBIG_SCHEMA,
        thinkingLevel: "low",
      },
      { signal },
    );

    const verdictMap = new Map<string, { isFalsePositive: boolean; note: string }>();
    for (const v of resp.verdicts ?? []) {
      verdictMap.set(v.issueId, v);
    }

    return issues
      .filter((iss) => !verdictMap.get(iss.id)?.isFalsePositive)
      .map((iss) => {
        const v = verdictMap.get(iss.id);
        return v?.note ? { ...iss, detail: `${iss.detail} [AI复核: ${v.note}]` } : iss;
      });
  } catch (err) {
    if (err instanceof GeminiAbortedError || signal?.aborted) {
      diagLog.warn("完整性核对", "已按人工指令停止 AI 辅助消歧，已保留规则初筛结果");
      return issues;
    }
    if (err instanceof GeminiPoolExhaustedError) {
      diagLog.warn(
        "完整性核对",
        `AI 辅助消歧中止，已保留规则初筛结果：${err.message}`,
      );
      throw err;
    }
    return issues;
  }
}
