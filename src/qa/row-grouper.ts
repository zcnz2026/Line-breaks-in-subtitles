import type { ImportedSubtitleSheet } from "../linebreak/types";
import type { QaAnalyzedRow, QaRowGroup, RoleFlags } from "./types";

export function normalizeLineNumberText(raw: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  // Excel numeric cells often serialize "438" as "438.0"
  if (/^\d+\.0+$/.test(s)) {
    return s.replace(/\.0+$/, "");
  }
  return s;
}

export function classifyRoleFlags(rawCharacter: string): RoleFlags {
  const raw = (rawCharacter ?? "").trim();
  const isTitle = /\btitle\b|标题|片名|栏目名|频道名/i.test(raw);
  const isCaption = /\bcaption\b|图解/i.test(raw);
  const isSubtitleAttr = /\bsubtitle\b|摘自/i.test(raw);
  const isHymn = /\bhymn\b|诗歌/i.test(raw);
  // Title / Caption (including composite roles like "Anchor (F)/\nCaption") render on video image -> green highlight
  // Subtitle (摘自) renders on subtitle strip -> MUST NOT be green highlight
  const shouldBeGreen = (isTitle || isCaption) && !isSubtitleAttr;
  return {
    raw,
    isTitle,
    isCaption,
    isSubtitleAttr,
    isHymn,
    shouldBeGreen,
  };
}

export function isRowCompletelyEmpty(
  line: string,
  character: string,
  chinese: string,
  english: string,
  target: string,
): boolean {
  return (
    !line.trim() &&
    !character.trim() &&
    !chinese.trim() &&
    !english.trim() &&
    !target.trim()
  );
}

/**
 * Joins split-screen target texts back into a single logical sentence (removing @)
 * for number checking, duplicate checking, and diffing against the original pre-linebreak script.
 */
export function joinTargetScreensToPlainText(screens: string[], isSpaceDelimited = true): string {
  const cleaned = screens
    .map((s) => (s ?? "").replace(/@/g, isSpaceDelimited ? " " : "").trim())
    .filter(Boolean);
  if (cleaned.length === 0) return "";
  return isSpaceDelimited
    ? cleaned.join(" ").replace(/\s{2,}/g, " ").trim()
    : cleaned.join("");
}

/**
 * Groups data rows in a subtitle sheet into logical parent+continuation groups,
 * assigns smart cross-screen IDs ("7", "7-1", "7-2"), and propagates parent metadata
 * (character, filter column, English/Chinese styling) to split-screen continuation rows.
 */
export function analyzeAndGroupSheetRows(
  sheet: ImportedSubtitleSheet,
  isSpaceDelimited = true,
): { analyzedRows: QaAnalyzedRow[]; groups: QaRowGroup[] } {
  const cm = sheet.columnMap;
  const getCell = (cells: string[], col: number): string =>
    col >= 0 && col < cells.length ? (cells[col] ?? "") : "";

  const analyzedRows: QaAnalyzedRow[] = [];
  const groups: QaRowGroup[] = [];
  let currentGroup: QaRowGroup | null = null;
  let continuationOffset = 0;

  for (let i = 0; i < sheet.rows.length; i += 1) {
    const row = sheet.rows[i];
    const lineRaw = getCell(row.rawCells, cm.lineCol);
    const normalizedLineId = normalizeLineNumberText(lineRaw);
    const character = getCell(row.rawCells, cm.characterCol).trim();
    const chinese = getCell(row.rawCells, cm.chineseCol);
    const english = getCell(row.rawCells, cm.englishCol);
    const target = getCell(row.rawCells, cm.targetCol);
    const audio = cm.audioCol !== undefined && cm.audioCol >= 0 ? getCell(row.rawCells, cm.audioCol) : "";
    const note = cm.noteCol >= 0 ? getCell(row.rawCells, cm.noteCol) : "";
    const filterCol = cm.filterCol ?? -1;
    const filter = filterCol >= 0 ? getCell(row.rawCells, filterCol).trim() : "";

    const completelyEmpty = isRowCompletelyEmpty(lineRaw, character, chinese, english, target);

    const isContinuation =
      !completelyEmpty &&
      currentGroup !== null &&
      !normalizedLineId &&
      !chinese.trim() &&
      !english.trim() &&
      Boolean(target.trim());

    const targetFillRgb = cm.targetCol >= 0 ? (row.cellFillRgb[cm.targetCol] ?? null) : null;
    const targetFontRgb = cm.targetCol >= 0 ? (row.cellFontRgb[cm.targetCol] ?? null) : null;
    const targetBold = cm.targetCol >= 0 ? Boolean(row.cellBold[cm.targetCol]) : false;
    const targetFormula =
      cm.targetCol >= 0 && row.cellFormulas ? (row.cellFormulas[cm.targetCol] ?? null) : null;
    const targetRichRuns =
      cm.targetCol >= 0 && row.cellRichRuns ? (row.cellRichRuns[cm.targetCol] ?? null) : null;

    const englishFontRgb = cm.englishCol >= 0 ? (row.cellFontRgb[cm.englishCol] ?? null) : null;
    const englishBold = cm.englishCol >= 0 ? Boolean(row.cellBold[cm.englishCol]) : false;
    const englishRichRuns =
      cm.englishCol >= 0 && row.cellRichRuns ? (row.cellRichRuns[cm.englishCol] ?? null) : null;
    const chineseBold = cm.chineseCol >= 0 ? Boolean(row.cellBold[cm.chineseCol]) : false;

    if (completelyEmpty) {
      const analyzed: QaAnalyzedRow = {
        row,
        rowIndex: i,
        excelRowNumber: row.excelRowNumber,
        groupId: -1,
        parentRowIndex: i,
        isContinuation: false,
        isCompletelyEmpty: true,
        smartLineId: `R${row.excelRowNumber}`,
        normalizedLineId: "",
        character: "",
        effectiveCharacter: "",
        roleFlags: classifyRoleFlags(""),
        chinese: "",
        english: "",
        target: "",
        audio: "",
        note,
        filter: "",
        effectiveFilter: "",
        targetFillRgb,
        targetFontRgb,
        targetBold,
        targetFormula,
        targetRichRuns,
        englishFontRgb,
        englishBold,
        englishRichRuns,
        chineseBold,
        parentEnglishFontRgb: null,
        parentEnglishBold: false,
        parentChineseBold: false,
        parentEnglishRichRuns: null,
      };
      analyzedRows.push(analyzed);
      continue;
    }

    if (isContinuation && currentGroup) {
      continuationOffset += 1;
      const parent = currentGroup.parentRow;
      const effectiveCharacter = character || parent.effectiveCharacter;
      const effectiveFilter = filter || parent.effectiveFilter;
      const smartLineId = `${currentGroup.smartBaseLineId}-${continuationOffset}`;
      const analyzed: QaAnalyzedRow = {
        row,
        rowIndex: i,
        excelRowNumber: row.excelRowNumber,
        groupId: currentGroup.groupId,
        parentRowIndex: parent.rowIndex,
        isContinuation: true,
        isCompletelyEmpty: false,
        smartLineId,
        normalizedLineId: "",
        character,
        effectiveCharacter,
        roleFlags: classifyRoleFlags(effectiveCharacter),
        chinese,
        english,
        target,
        audio,
        note,
        filter,
        effectiveFilter,
        targetFillRgb,
        targetFontRgb,
        targetBold,
        targetFormula,
        targetRichRuns,
        englishFontRgb,
        englishBold,
        englishRichRuns,
        chineseBold,
        parentEnglishFontRgb: parent.englishFontRgb,
        parentEnglishBold: parent.englishBold,
        parentChineseBold: parent.chineseBold,
        parentEnglishRichRuns: parent.englishRichRuns,
      };
      analyzedRows.push(analyzed);
      currentGroup.rows.push(analyzed);
      currentGroup.combinedTargetScreens.push(target);
      currentGroup.combinedTargetNoAt = joinTargetScreensToPlainText(
        currentGroup.combinedTargetScreens,
        isSpaceDelimited,
      );
    } else {
      const groupId = groups.length;
      continuationOffset = 0;
      const smartBaseLineId = normalizedLineId || `R${row.excelRowNumber}`;
      const analyzed: QaAnalyzedRow = {
        row,
        rowIndex: i,
        excelRowNumber: row.excelRowNumber,
        groupId,
        parentRowIndex: i,
        isContinuation: false,
        isCompletelyEmpty: false,
        smartLineId: smartBaseLineId,
        normalizedLineId,
        character,
        effectiveCharacter: character,
        roleFlags: classifyRoleFlags(character),
        chinese,
        english,
        target,
        audio,
        note,
        filter,
        effectiveFilter: filter,
        targetFillRgb,
        targetFontRgb,
        targetBold,
        targetFormula,
        targetRichRuns,
        englishFontRgb,
        englishBold,
        englishRichRuns,
        chineseBold,
        parentEnglishFontRgb: englishFontRgb,
        parentEnglishBold: englishBold,
        parentChineseBold: chineseBold,
        parentEnglishRichRuns: englishRichRuns,
      };
      analyzedRows.push(analyzed);
      currentGroup = {
        groupId,
        smartBaseLineId,
        parentRow: analyzed,
        rows: [analyzed],
        combinedTargetScreens: target.trim() ? [target] : [],
        combinedTargetNoAt: joinTargetScreensToPlainText(
          target.trim() ? [target] : [],
          isSpaceDelimited,
        ),
        chinese,
        english,
        effectiveCharacter: character,
        effectiveFilter: filter,
      };
      groups.push(currentGroup);
    }
  }

  return { analyzedRows, groups };
}
