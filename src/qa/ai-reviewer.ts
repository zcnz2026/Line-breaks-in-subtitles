import {
  GeminiAbortedError,
  GeminiPoolExhaustedError,
  type GeminiPoolClient,
} from "../ai/gemini-client";
import type { LineBreakLanguageSpec } from "../linebreak/types";
import { diagLog } from "../platform/diag-log";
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
 * Gemini 4 Hydrogen has a 1,048,576-token context window & 65,536-token output pool,
 * while Free Tier only allows 20 RPD/project. Batching 220 screens (~12K compact tokens)
 * per call reduces an 862-row episode from 40 calls down to just 4 calls while giving AI
 * ~15 minutes of continuous story context for proper-noun consistency.
 */
export const QA_AI_SCREENS_PER_BATCH = 220;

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

  const chunks = chunkRowGroups(groups, QA_AI_SCREENS_PER_BATCH);
  if (chunks.length === 0) return [];

  const issues: QaIssue[] = [];
  let seq = 0;
  let abortedByPoolErr: Error | null = null;

  const pushPart1Findings = (findings: RawPart1Finding[]) => {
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

      issues.push({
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
  };

  const pushPart2Findings = (findings: RawPart2Finding[]) => {
    for (const f of findings) {
      const ar = rowByIdx.get(f.rowIndex);
      if (!ar) continue;
      const cleanSuggested = (f.suggestedText || "").replace(/[\r\n]+/g, " ").trim();
      const cleanReason = (f.reason || "").replace(/[\r\n]+/g, " ").trim();
      issues.push({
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

  const combinedMode = runPart1 && runPart2;
  const stageTag = combinedMode ? "AI 双阶段合审" : runPart1 ? "AI 断行审核" : "AI 译文终审";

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

  for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
    if (shouldStop?.() || signal?.aborted) break;
    const chunkScreens = chunks[cIdx].reduce((s, g) => s + g.rows.length, 0);
    diagLog.info(
      stageTag,
      `请求第 ${cIdx + 1}/${chunks.length} 批（${chunkScreens} 屏 · 大窗合并省配额）...`,
    );
    onProgress?.(
      Math.round(((cIdx + 0.35) / chunks.length) * 100),
      `${stageTag} 第 ${cIdx + 1}/${chunks.length} 批（${chunkScreens} 屏）...`,
    );

    const tChunk = Date.now();
    const compactBody = serializeGroupsForPrompt(chunks[cIdx]);

    try {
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
          { signal },
        );
        const p1 = resp.part1Findings ?? [];
        const p2 = resp.part2Findings ?? [];
        pushPart1Findings(p1);
        pushPart2Findings(p2);
        diagLog.info(
          stageTag,
          `第 ${cIdx + 1}/${chunks.length} 批完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：PART1 检出 ${p1.length} 处，PART2 检出 ${p2.length} 处`,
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
          { signal },
        );
        const p1 = resp.findings ?? [];
        pushPart1Findings(p1);
        diagLog.info(
          stageTag,
          `第 ${cIdx + 1}/${chunks.length} 批完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：检出 ${p1.length} 处`,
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
          { signal },
        );
        const p2 = resp.findings ?? [];
        pushPart2Findings(p2);
        diagLog.info(
          stageTag,
          `第 ${cIdx + 1}/${chunks.length} 批完成（${((Date.now() - tChunk) / 1000).toFixed(1)}s）：检出 ${p2.length} 处`,
        );
      }
      onProgress?.(
        Math.round(((cIdx + 1) / chunks.length) * 100),
        `${stageTag} 已完成 ${cIdx + 1}/${chunks.length} 批`,
      );
    } catch (err) {
      if (err instanceof GeminiAbortedError || signal?.aborted || shouldStop?.()) {
        diagLog.warn(
          stageTag,
          `已按人工指令在第 ${cIdx + 1}/${chunks.length} 批停止，已保留全部规则与已完成批次结果`,
        );
        break;
      }
      if (err instanceof GeminiPoolExhaustedError) {
        abortedByPoolErr = err;
        diagLog.error(
          stageTag,
          `第 ${cIdx + 1}/${chunks.length} 批中止，已保留此前全部规则与已完成批次结果：${err.message}`,
        );
        break;
      }
      throw err;
    }
  }

  if (abortedByPoolErr) {
    issues.unshift({
      id: "ai_pool_interrupted",
      module: "ai",
      ruleId: runPart1 ? "ai_part1_linebreak" : "ai_part2_translation",
      severity: "warn",
      rowIndex: -1,
      excelRowNumber: 0,
      smartLineId: "全局",
      title: "AI 深度审核因配额或服务器拥堵提前中止（已保留全部规则与已完成批次结果）",
      detail: abortedByPoolErr.message,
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
