import { createSubtitleMeasurer } from "../linebreak/measurer";
import { isGreenFillRgb } from "../linebreak/tokenizer";
import type { LineBreakLanguageSpec } from "../linebreak/types";
import type { QaAnalyzedRow, QaIssue, QaOptions } from "./types";

const NO_SPACE_LANGS = new Set(["th", "my", "km", "lo", "ja"]);
const PERIOD_BEFORE_AT_RE = /(?:\.|။|।|។|։)[ \t]*@/;
const INTERNAL_CLAUSE_PUNCT_RE = /[,;:—–.?!。？！،؛]/;
const NO_SUBTITLE_NOTE_RE = /不出字幕|删除字幕|删掉字幕|不加字幕|无字幕/i;

function isStartsWithLowercase(text: string): boolean {
  const stripped = text.trim().replace(/^[«»"“”„'‘’‚([（¿¡\-–—\s]+/, "");
  if (!stripped) return false;
  const first = [...stripped][0] ?? "";
  return first.toLowerCase() === first && first.toUpperCase() !== first;
}

function isEndsWithSentenceEnd(text: string): boolean {
  const stripped = text.trim().replace(/[«»"“”'‘’)\]]+$/g, "");
  return /[.?!…။।។։]$/.test(stripped);
}

/**
 * Safely cleans extra whitespace in target subtitle cell, honoring:
 * - Thai exception: NEVER collapses internal double spaces (double space = period in Thai).
 * - Preserves `@` without spaces around it.
 */
export function cleanExtraSpacesSafe(text: string, langCode: string): string {
  if (langCode === "th") {
    return text.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]*@[ \t]*/g, "@");
  }
  return text
    .replace(/^[ \t]+|[ \t]+$/g, "")
    .replace(/[ \t]*@[ \t]*/g, "@")
    .replace(/[ \t]{2,}/g, " ");
}

/**
 * Module 1: Deterministic line-break & formatting hard rules (8 sub-features).
 */
export function runFormatRules(
  analyzedRows: QaAnalyzedRow[],
  spec: LineBreakLanguageSpec,
  options: QaOptions,
): QaIssue[] {
  const issues: QaIssue[] = [];
  const measurer = createSubtitleMeasurer(spec);
  const isSpaceDelimited = !NO_SPACE_LANGS.has(spec.code);
  const isThai = spec.code === "th";

  let seq = 0;
  const nextId = (prefix: string, rIdx: number) => `${prefix}_${rIdx}_${++seq}`;

  for (const ar of analyzedRows) {
    // Sub-feature 8a: Completely empty rows
    if (ar.isCompletelyEmpty) {
      if (options.checkEmptyRowsAndNoSub) {
        issues.push({
          id: nextId("fmt_empty", ar.rowIndex),
          module: "format",
          ruleId: "fmt_empty_row",
          severity: "warn",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "多余完全空白行",
          detail: "中/英/外文及角色列均为空，可安全删除该空白行（写回时严格保留原有 Line 序号，绝不重排）",
          fixKind: "delete_empty_row",
          acceptedFix: true,
        });
      }
      continue;
    }

    const rawTarget = ar.target;
    const trimmed = rawTarget.trim();
    const isGreenRow = ar.roleFlags.shouldBeGreen || isGreenFillRgb(ar.targetFillRgb);
    const isSubtitleAttr = ar.roleFlags.isSubtitleAttr;

    // Sub-feature 8b: "不出字幕 / 删除字幕" note warning
    if (options.checkEmptyRowsAndNoSub && trimmed && NO_SUBTITLE_NOTE_RE.test(ar.note)) {
      issues.push({
        id: nextId("fmt_nosub", ar.rowIndex),
        module: "format",
        ruleId: "fmt_no_subtitle_note",
        severity: "warn",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: "备注提示不出字幕但目标列非空",
        detail: `备注栏内容为「${ar.note.trim()}」，请核对是否应清空本行外文字幕`,
        originalText: rawTarget,
      });
    }

    // Sub-feature 7: Residual spreadsheet formula in target column
    if (options.checkTargetFormula && ar.targetFormula) {
      issues.push({
        id: nextId("fmt_formula", ar.rowIndex),
        module: "format",
        ruleId: "fmt_target_formula",
        severity: "error",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: "目标字幕列残留函数公式",
        detail: `检测到公式「${ar.targetFormula.slice(0, 60)}」，后期剪辑导出字幕会失败，必须保留纯文本值并清除公式`,
        originalText: ar.targetFormula,
        suggestedText: rawTarget,
        fixKind: "clear_target_formula",
        acceptedFix: true,
      });
    }

    if (!trimmed) continue;

    // Sub-feature 5: Manual newline (\n / ^l / ^p) forbidden in non-green subtitle-strip rows
    if (options.checkManualNewline && !isGreenRow && /[\r\n]/.test(rawTarget)) {
      const cleanedNl = rawTarget.replace(/\r?\n+/g, isSpaceDelimited ? " " : "").trim();
      issues.push({
        id: nextId("fmt_nl", ar.rowIndex),
        module: "format",
        ruleId: "fmt_manual_newline",
        severity: "error",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: "非绿底字幕行包含手动换行符",
        detail: "白色字幕带行严禁使用手动换行符 (Alt+Enter / \\n)，双行断行只能使用 @",
        originalText: rawTarget,
        suggestedText: cleanedNl,
        fixKind: "replace_target_text",
        acceptedFix: false,
      });
    }

    const atMatches = trimmed.match(/@/g) ?? [];
    const atCount = atMatches.length;

    // Sub-feature 2: @ syntax checks (multi-@, edge-@, spaces around @)
    if (options.checkAtSyntax) {
      if (atCount > 1 && !isGreenRow) {
        issues.push({
          id: nextId("fmt_multi_at", ar.rowIndex),
          module: "format",
          ruleId: "fmt_multi_at",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: `单屏含多个 @（共 ${atCount} 个）`,
          detail: "正常字幕带每屏最多允许 1 个 @（双行），超过需拆分为多屏",
          originalText: rawTarget,
        });
      }

      if (trimmed.startsWith("@") || trimmed.endsWith("@")) {
        const fixedEdge = trimmed.replace(/^@+|@+$/g, "").trim();
        issues.push({
          id: nextId("fmt_edge_at", ar.rowIndex),
          module: "format",
          ruleId: "fmt_edge_at",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "句首或句尾包含多余 @",
          detail: "禁止在单元格开头或结尾出现 @ 符号",
          originalText: rawTarget,
          suggestedText: fixedEdge,
          fixKind: "replace_target_text",
          acceptedFix: true,
        });
      }

      if (/[ \t]+@|@[ \t]+/.test(rawTarget)) {
        const fixedAtSpace = rawTarget.replace(/[ \t]*@[ \t]*/g, "@");
        issues.push({
          id: nextId("fmt_at_sp", ar.rowIndex),
          module: "format",
          ruleId: "fmt_at_spaces",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "@ 前后存在多余空格",
          detail: "禁止出现「 @」或「@ 」，应直接替换为「@」",
          originalText: rawTarget,
          suggestedText: fixedAtSpace,
          fixKind: "replace_target_text",
          acceptedFix: true,
        });
      }
    }

    // Sub-feature 6: Extra spaces check (target column only; Thai double-space & graphic caption exceptions)
    if (options.checkExtraSpaces) {
      const hasEdgeSpace = rawTarget !== rawTarget.replace(/^[ \t]+|[ \t]+$/g, "");
      const hasMultiInternalSpace = !isThai && /[ \t]{2,}/.test(rawTarget);
      if (hasEdgeSpace || hasMultiInternalSpace) {
        const cleaned = cleanExtraSpacesSafe(rawTarget, spec.code);
        if (cleaned !== rawTarget) {
          const reasons: string[] = [];
          if (hasEdgeSpace) reasons.push("首尾多余空格（会导致字幕不居中/偏左）");
          if (hasMultiInternalSpace) reasons.push("句中连续多个空格");
          issues.push({
            id: nextId("fmt_sp", ar.rowIndex),
            module: "format",
            ruleId: "fmt_extra_spaces",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: isGreenRow ? "图解词含多余空格（请核对排版意图）" : "存在多余空格",
            detail: isGreenRow
              ? `检测到${reasons.join("、")}；图解词可能有意保留空格排版，默认不自动清理，请勾选确认`
              : `检测到${reasons.join("、")}${isThai ? "（已启用泰语双空格保护，仅清理首尾空格）" : ""}`,
            originalText: rawTarget,
            suggestedText: cleaned,
            fixKind: "replace_target_text",
            acceptedFix: !isGreenRow,
          });
        }
      }
    }

    // Below checks apply to normal subtitle-strip rows (skip green Titles/Captions and optionally Subtitle 摘自)
    if (isGreenRow) continue;
    if (isSubtitleAttr && options.excludeSubtitleLengthCheck) continue;

    // Sub-feature 1: Character/Ruler limit & missing/excess @
    if (options.checkLengthAndAt) {
      if (atCount === 0) {
        const total = measurer.measure(trimmed);
        if (total > measurer.singleLimit) {
          const isSoftZone =
            total <= measurer.softNoBreakLimit && !INTERNAL_CLAUSE_PUNCT_RE.test(trimmed);
          issues.push({
            id: nextId("fmt_long", ar.rowIndex),
            module: "format",
            ruleId: "fmt_long_missing_at",
            severity: isSoftZone ? "warn" : "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: isSoftZone
              ? `软放行区漏断行 (${total}/${measurer.singleLimit})`
              : `超过单行上限却漏断行 (${total}/${measurer.singleLimit})`,
            detail: isSoftZone
              ? `当前长度 ${total} 处于 ${measurer.singleLimit + 1}~${measurer.softNoBreakLimit} 软放行区且句中无标点，若加 @ 会拆碎专名/词组可保留不断行`
              : `当前长度 ${total} 超过单行上限 ${measurer.singleLimit}，且未包含 @ 断行符`,
            originalText: rawTarget,
          });
        }
      } else if (atCount === 1) {
        const atIdx = trimmed.indexOf("@");
        const left = trimmed.slice(0, atIdx).trim();
        const right = trimmed.slice(atIdx + 1).trim();
        const totalWithoutAt =
          spec.mode === "char"
            ? trimmed.length
            : measurer.measure(`${left}${isSpaceDelimited ? " " : ""}${right}`);

        if (totalWithoutAt <= measurer.singleLimit) {
          const merged = `${left}${isSpaceDelimited ? " " : ""}${right}`.trim();
          issues.push({
            id: nextId("fmt_short", ar.rowIndex),
            module: "format",
            ruleId: "fmt_short_has_at",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: `未超上限却多断行 (${totalWithoutAt}/${measurer.singleLimit})`,
            detail: `当前总长 ${totalWithoutAt} ≤ 单行上限 ${measurer.singleLimit}，单行可放下不应加 @`,
            originalText: rawTarget,
            suggestedText: merged,
            fixKind: "replace_target_text",
            acceptedFix: false,
          });
        }

        const mLeft = measurer.measure(left);
        const mRight = measurer.measure(right);
        if (mLeft > measurer.singleLimit || mRight > measurer.singleLimit) {
          issues.push({
            id: nextId("fmt_half", ar.rowIndex),
            module: "format",
            ruleId: "fmt_half_over_limit",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: `@ 前或后半行超长 (${mLeft} / ${mRight})`,
            detail: `@ 前长度 ${mLeft}、@ 后长度 ${mRight}，单行上限为 ${measurer.singleLimit}，需调整 @ 位置或拆分成两屏`,
            originalText: rawTarget,
          });
        }
      }
    }

    // Sub-feature 3: @ top/bottom line length balance (cannot reach >= 3x / < 1/3)
    if (options.checkAtBalance && atCount === 1) {
      const atIdx = trimmed.indexOf("@");
      const left = trimmed.slice(0, atIdx).trim();
      const right = trimmed.slice(atIdx + 1).trim();
      const mLeft = measurer.measure(left);
      const mRight = measurer.measure(right);
      if (mLeft > 0 && mRight > 0) {
        const big = Math.max(mLeft, mRight);
        const small = Math.min(mLeft, mRight);
        const ratio = big / small;
        if (ratio >= options.maxAtRatio) {
          issues.push({
            id: nextId("fmt_ratio", ar.rowIndex),
            module: "format",
            ruleId: "fmt_at_imbalance",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: `@ 前后长度差距悬殊 (${mLeft}:${mRight}, ${ratio.toFixed(1)}x)`,
            detail: `上下两行长度比达到 ${ratio.toFixed(2)} 倍（规范要求不能达到 ${options.maxAtRatio} 倍 / 较短侧不少于另一侧的 1/3），影响字幕美观`,
            originalText: rawTarget,
          });
        }
      }
    }

    // Sub-feature 4: Period before @ (.@ / ။@ / ।@ / ។@) missed screen split
    if (options.checkPeriodBeforeAt && PERIOD_BEFORE_AT_RE.test(trimmed)) {
      const startsLower = isStartsWithLowercase(trimmed);
      const endsComplete = isEndsWithSentenceEnd(trimmed);
      const mustSplit = startsLower || !endsComplete;
      issues.push({
        id: nextId("fmt_dot_at", ar.rowIndex),
        module: "format",
        ruleId: "fmt_period_before_at",
        severity: mustSplit ? "error" : "info",
        rowIndex: ar.rowIndex,
        excelRowNumber: ar.excelRowNumber,
        smartLineId: ar.smartLineId,
        title: mustSplit ? "句号处断行漏分屏 (.@)" : "句号处同屏断行 (.@ 提示复核)",
        detail: mustSplit
          ? `检测到句号接 @，且${startsLower ? "首字母小写（承接上句残句）" : "句尾非完整句号（下句未完结）"}，属于半句拼新句，必须分屏`
          : "检测到句号接 @，但前后似为两句完整短句；如语义自然可保持同屏，否则建议分屏",
        originalText: rawTarget,
      });
    }
  }

  return issues;
}
