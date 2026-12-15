import type { ImportedSubtitleSheet } from "../linebreak/types";
import { cleanExtraSpacesSafe } from "./format-rules";
import type { QaIssue, QaRunReport, QaSeverity } from "./types";

export interface QaRowFixPatch {
  rowIndex: number;
  excelRowNumber: number;
  deleteRow: boolean;
  originalTargetText: string;
  finalTargetText: string;
  targetTextChanged: boolean;
  clearTargetFormula: boolean;
  rowFillAction: "set_green" | "clear_green" | null;
  targetFontAction: "set_god_red_bold" | "set_black_regular" | null;
  issues: QaIssue[];
  highestSeverity: QaSeverity | "ok";
  statusLabel: string;
  noteSingleLine: string;
}

export interface QaAppliedPlan {
  patchesByRow: Map<number, QaRowFixPatch>;
  deletedRowIndices: Set<number>;
  globalIssues: QaIssue[];
  appliedFixCount: number;
}

function severityRank(sev: QaSeverity | "ok"): number {
  if (sev === "error") return 3;
  if (sev === "warn") return 2;
  if (sev === "info") return 1;
  return 0;
}

function sanitizeSingleLine(s: string): string {
  return (s || "").replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Computes a deterministic per-row fix & annotation plan from a QaRunReport,
 * combining all accepted auto-fixes safely without clobbering one another.
 */
export function buildQaAppliedPlan(
  sheet: ImportedSubtitleSheet,
  report: QaRunReport,
): QaAppliedPlan {
  const issuesByRow = new Map<number, QaIssue[]>();
  const globalIssues: QaIssue[] = [];

  for (const iss of report.issues) {
    if (iss.rowIndex < 0) {
      globalIssues.push(iss);
      continue;
    }
    const arr = issuesByRow.get(iss.rowIndex) ?? [];
    arr.push(iss);
    issuesByRow.set(iss.rowIndex, arr);
  }

  const patchesByRow = new Map<number, QaRowFixPatch>();
  const deletedRowIndices = new Set<number>();
  let appliedFixCount = 0;

  for (const ar of report.analyzedRows) {
    const rowIssues = issuesByRow.get(ar.rowIndex) ?? [];
    let deleteRow = false;
    let clearTargetFormula = false;
    let rowFillAction: QaRowFixPatch["rowFillAction"] = null;
    let targetFontAction: QaRowFixPatch["targetFontAction"] = null;
    let finalText = ar.target;

    // Apply accepted fixes in deterministic order so text fixes compose cleanly
    const accepted = rowIssues.filter((i) => i.acceptedFix && i.fixKind);

    // 1. Structural / formula / style fixes
    for (const iss of accepted) {
      if (iss.fixKind === "delete_empty_row") {
        deleteRow = true;
        appliedFixCount += 1;
      } else if (iss.fixKind === "clear_target_formula") {
        clearTargetFormula = true;
        appliedFixCount += 1;
      } else if (iss.fixKind === "set_row_green") {
        rowFillAction = "set_green";
        appliedFixCount += 1;
      } else if (iss.fixKind === "clear_row_green") {
        rowFillAction = "clear_green";
        appliedFixCount += 1;
      } else if (iss.fixKind === "set_target_god_style") {
        targetFontAction = "set_god_red_bold";
        appliedFixCount += 1;
      } else if (iss.fixKind === "set_target_normal_style") {
        targetFontAction = "set_black_regular";
        appliedFixCount += 1;
      }
    }

    // 2. Composable text fixes (AI / full replacement first, then whitespace/@ cleanups)
    const textFixes = accepted.filter((i) => i.fixKind === "replace_target_text");
    const nonWhitespaceFixes = textFixes.filter(
      (i) => i.ruleId !== "fmt_at_spaces" && i.ruleId !== "fmt_extra_spaces" && i.ruleId !== "fmt_edge_at",
    );
    for (const iss of nonWhitespaceFixes) {
      if (iss.suggestedText !== undefined) {
        finalText = iss.suggestedText;
        appliedFixCount += 1;
      }
    }
    if (textFixes.some((i) => i.ruleId === "fmt_edge_at")) {
      finalText = finalText.trim().replace(/^@+|@+$/g, "").trim();
      appliedFixCount += 1;
    }
    if (textFixes.some((i) => i.ruleId === "fmt_at_spaces")) {
      finalText = finalText.replace(/[ \t]*@[ \t]*/g, "@");
      appliedFixCount += 1;
    }
    if (textFixes.some((i) => i.ruleId === "fmt_extra_spaces")) {
      finalText = cleanExtraSpacesSafe(finalText, report.langSpec.code);
      appliedFixCount += 1;
    }

    if (deleteRow) {
      deletedRowIndices.add(ar.rowIndex);
    }

    const unfixedIssues = rowIssues.filter((i) => !(i.acceptedFix && i.fixKind));
    let highestSeverity: QaSeverity | "ok" = "ok";
    let unfixedErrCnt = 0;
    let unfixedWarnCnt = 0;
    let unfixedInfoCnt = 0;
    for (const iss of unfixedIssues) {
      if (iss.severity === "error") unfixedErrCnt += 1;
      else if (iss.severity === "warn") unfixedWarnCnt += 1;
      else unfixedInfoCnt += 1;
      if (severityRank(iss.severity) > severityRank(highestSeverity)) {
        highestSeverity = iss.severity;
      }
    }

    let statusLabel = "通过";
    if (rowIssues.length > 0 && unfixedIssues.length === 0) {
      statusLabel = "已自动修复";
    } else if (unfixedIssues.length > 0) {
      const parts: string[] = [];
      if (unfixedErrCnt > 0) parts.push(`错×${unfixedErrCnt}`);
      if (unfixedWarnCnt > 0) parts.push(`警×${unfixedWarnCnt}`);
      if (unfixedInfoCnt > 0) parts.push(`提×${unfixedInfoCnt}`);
      if (accepted.length > 0) parts.push(`已修×${accepted.length}`);
      statusLabel = parts.join(" ");
    }

    const noteParts = rowIssues.map((iss) => {
      const tag =
        iss.acceptedFix && iss.fixKind
          ? "已修"
          : iss.severity === "error"
            ? "错误"
            : iss.severity === "warn"
              ? "警告"
              : "提示";
      const sug =
        iss.suggestedText && iss.suggestedText !== iss.originalText && !(iss.acceptedFix && iss.fixKind)
          ? ` → 建议: ${iss.suggestedText}`
          : "";
      return `[${tag}] ${iss.title}${sug}`;
    });

    patchesByRow.set(ar.rowIndex, {
      rowIndex: ar.rowIndex,
      excelRowNumber: ar.excelRowNumber,
      deleteRow,
      originalTargetText: ar.target,
      finalTargetText: finalText,
      targetTextChanged: finalText !== ar.target,
      clearTargetFormula,
      rowFillAction,
      targetFontAction,
      issues: rowIssues,
      highestSeverity,
      statusLabel,
      noteSingleLine: sanitizeSingleLine(noteParts.join(" | ")),
    });
  }

  // Ensure every sheet row has a patch entry
  for (let i = 0; i < sheet.rows.length; i += 1) {
    if (!patchesByRow.has(i)) {
      const r = sheet.rows[i];
      const tgt = r.rawCells[sheet.columnMap.targetCol] ?? "";
      patchesByRow.set(i, {
        rowIndex: i,
        excelRowNumber: r.excelRowNumber,
        deleteRow: false,
        originalTargetText: tgt,
        finalTargetText: tgt,
        targetTextChanged: false,
        clearTargetFormula: false,
        rowFillAction: null,
        targetFontAction: null,
        issues: [],
        highestSeverity: "ok",
        statusLabel: "通过",
        noteSingleLine: "",
      });
    }
  }

  return {
    patchesByRow,
    deletedRowIndices,
    globalIssues,
    appliedFixCount,
  };
}
