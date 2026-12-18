import { createSubtitleMeasurer } from "../linebreak/measurer";
import { isGreenFillRgb } from "../linebreak/tokenizer";
import type { ImportedSubtitleSheet, LineBreakLanguageSpec } from "../linebreak/types";
import type { SubtitleLineBreakReadiness } from "./types";

const BROKEN_TAB_PRIMARY_RE = /(?:_已断行|断行后|断行稿)/i;
const BROKEN_TAB_SECONDARY_RE = /(?:成品|终稿)/i;
const CHECKED_OUTPUT_TAB_RE = /_已检查(?:_\d+)?$/i;

export function isLikelyLineBrokenTabTitle(title: string): boolean {
  const s = (title || "").trim();
  if (!s || CHECKED_OUTPUT_TAB_RE.test(s)) return false;
  return BROKEN_TAB_PRIMARY_RE.test(s) || BROKEN_TAB_SECONDARY_RE.test(s);
}

/**
 * Picks the best default tab to open/check inside a multi-sheet Google Spreadsheet for Subtitle QA.
 * Unlike line-breaking (which targets raw pre-break tabs), QA targets already line-broken tabs
 * (`*_已断行`, `断行稿`, `成品`). When a pasted URL carries default `#gid=0` pointing at a raw
 * source tab while an explicit `*_已断行` / `成品` sibling tab exists, prefers the broken tab so
 * users don't accidentally run QA on an unbroken raw script.
 */
export function pickBestQaTabId(
  tabs: Array<{ sheetId: number; title: string }>,
  urlGid: number | null,
): number | undefined {
  if (tabs.length === 0) return undefined;

  const nonChecked = tabs.filter((t) => !CHECKED_OUTPUT_TAB_RE.test(t.title));
  const pool = nonChecked.length > 0 ? nonChecked : tabs;
  const primaryBroken = pool.find((t) => BROKEN_TAB_PRIMARY_RE.test(t.title));
  const secondaryBroken = pool.find((t) => BROKEN_TAB_SECONDARY_RE.test(t.title));
  const bestBroken = primaryBroken ?? secondaryBroken;

  if (urlGid !== null) {
    const byGid = tabs.find((t) => t.sheetId === urlGid);
    if (byGid) {
      // Honor explicit gid when it already points to a line-broken/finished tab,
      // or when the spreadsheet has no explicit broken tab to prefer over it.
      if (isLikelyLineBrokenTabTitle(byGid.title) || !bestBroken) {
        return byGid.sheetId;
      }
      // Otherwise (e.g. default #gid=0 on raw source tab while *_已断行 / 成品 exists), prefer the broken tab.
      return bestBroken.sheetId;
    }
  }

  return (bestBroken ?? pool[0]).sheetId;
}

/**
 * Inspects a loaded subtitle sheet to determine whether it has actually been line-broken (`@` / split)
 * vs. being a raw pre-linebreak script (zero or near-zero `@` despite many long over-limit lines).
 */
export function assessSubtitleLineBreakReadiness(
  sheet: ImportedSubtitleSheet,
  spec: LineBreakLanguageSpec,
): SubtitleLineBreakReadiness {
  const measurer = createSubtitleMeasurer(spec);
  const { targetCol, characterCol, lineCol } = sheet.columnMap;

  let totalContentRows = 0;
  let atRowCount = 0;
  let continuationRowCount = 0;
  let overSingleNoAtCount = 0;
  let overDoubleNoAtCount = 0;

  for (const row of sheet.rows) {
    const text = (row.rawCells[targetCol] ?? "").trim();
    if (!text) continue;

    // Skip rows marked "不出字幕"
    const isNoSub = row.rawCells.some((c, idx) => idx !== targetCol && /不出字幕/u.test(c ?? ""));
    if (isNoSub) continue;

    // Skip green-highlighted graphic cards and Title/Caption/Subtitle rows
    const fillRgb = row.cellFillRgb?.[targetCol];
    if (isGreenFillRgb(fillRgb)) continue;
    const role = characterCol >= 0 ? (row.rawCells[characterCol] ?? "").trim() : "";
    if (/^(?:title|caption|subtitle)$/i.test(role) || /\b(?:title|caption)\b/i.test(role)) continue;

    totalContentRows += 1;

    const lineId = lineCol >= 0 ? (row.rawCells[lineCol] ?? "").trim() : "";
    if (!lineId || /-\s*[2-9]\d*$/.test(lineId)) {
      continuationRowCount += 1;
    }

    if (text.includes("@")) {
      atRowCount += 1;
      continue;
    }

    const measured = measurer.measure(text);
    if (measured > measurer.softNoBreakLimit) {
      overSingleNoAtCount += 1;
    }
    if (measured > measurer.doubleLimit) {
      overDoubleNoAtCount += 1;
    }
  }

  const zeroAtRaw =
    atRowCount === 0 &&
    continuationRowCount <= 2 &&
    (overSingleNoAtCount >= 5 ||
      overDoubleNoAtCount >= 3 ||
      (totalContentRows >= 10 && overSingleNoAtCount / totalContentRows >= 0.2));

  const traceAtRaw =
    atRowCount <= 2 &&
    overSingleNoAtCount >= 15 &&
    atRowCount / Math.max(1, overSingleNoAtCount) < 0.05;

  const isLikelyUnbroken = zeroAtRaw || traceAtRaw;

  const summary = isLikelyUnbroken
    ? `疑似未断行原稿（仅 ${atRowCount} 处 @，有 ${overSingleNoAtCount} 行超单行上限未断${overDoubleNoAtCount > 0 ? `，其中 ${overDoubleNoAtCount} 行超双行未分屏` : ""}）`
    : `已含 ${atRowCount} 处 @ 断行（正文 ${totalContentRows} 行${overSingleNoAtCount > 0 ? `，超限未断 ${overSingleNoAtCount} 行` : ""}）`;

  return {
    isLikelyUnbroken,
    totalContentRows,
    atRowCount,
    continuationRowCount,
    overSingleNoAtCount,
    overDoubleNoAtCount,
    summary,
  };
}
