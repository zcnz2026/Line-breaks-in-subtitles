import { isGreenFillRgb } from "../linebreak/tokenizer";
import type { QaAnalyzedRow, QaIssue, QaOptions } from "./types";

const DARK_RED_HEX = "CC0000";

export function isDarkRedFontRgb(rgb: string | null | undefined): boolean {
  if (!rgb) return false;
  const clean = rgb.replace(/^#/, "").slice(-6).toUpperCase();
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  // Dark Red 1 (#CC0000), Dark Red 2 (#990000), and close red variants
  return r >= 130 && g <= 60 && b <= 60;
}

function isNeutralFillRgb(rgb: string | null | undefined): boolean {
  if (!rgb) return true;
  const clean = rgb.replace(/^#/, "").slice(-6).toUpperCase();
  return clean === "FFFFFF" || clean === "000000";
}

const CHURCH_HYMN_RE = /教会诗歌|含教会诗歌/i;
const HUMAN_ANSWER_RE = /人的回答|台词/i;
const MIXED_EMBEDDED_RE = /含神话|含圣经|含书名|含标题|引用/i;
const GOD_WORD_FILTER_RE =
  /《话[・·\s]|话在肉身显现|神话诗歌|神话标题|神话书名|^神话$|选集|基督的发表|全能神说|主耶稣|耶和华|启示先知/i;
const BIBLE_FILTER_RE =
  /圣经|新约|旧约|经文|\b(?:bible|genesis|exodus|psalm|isaiah|matthew|mark|luke|john|acts|romans|corinthians|revelation)\b/i;

function hasMixedRedRuns(
  runs: Array<{ text: string; bold?: boolean; fontRgb?: string | null }> | null | undefined,
): boolean {
  if (!runs || runs.length < 2) return false;
  let hasRed = false;
  let hasNonRed = false;
  for (const r of runs) {
    if (!r.text.trim()) continue;
    if (isDarkRedFontRgb(r.fontRgb)) hasRed = true;
    else hasNonRed = true;
  }
  return hasRed && hasNonRed;
}

/**
 * Module 2: Fill highlight (#00FF00) & Font color/bold (#CC0000 + bold vs black regular)
 * & Rich-text mixed-color + Bible copyright attribution notice (3 sub-features).
 */
export function runStyleRules(
  analyzedRows: QaAnalyzedRow[],
  options: QaOptions,
): QaIssue[] {
  const issues: QaIssue[] = [];
  let seq = 0;
  const nextId = (prefix: string, rIdx: number) => `${prefix}_${rIdx}_${++seq}`;

  const bibleRows: string[] = [];

  for (const ar of analyzedRows) {
    if (ar.isCompletelyEmpty) continue;
    const hasAnyContent = Boolean(ar.target.trim() || ar.english.trim() || ar.chinese.trim());
    if (!hasAnyContent) continue;

    const targetIsGreen = isGreenFillRgb(ar.targetFillRgb);
    const rowHasGreen = targetIsGreen || ar.row.isGreenHighlight;

    // Sub-feature 9: Green highlight (#00FF00) compliance
    if (options.checkGreenHighlight) {
      if (ar.roleFlags.shouldBeGreen) {
        if (!targetIsGreen) {
          issues.push({
            id: nextId("style_green", ar.rowIndex),
            module: "style",
            ruleId: "style_missing_green",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "图解词/标题漏标高亮绿",
            detail: `角色列为「${ar.effectiveCharacter}」（画面文字），目标字幕列必须标高亮绿色 (#00FF00)`,
            originalText: ar.target,
            fixKind: "set_row_green",
            acceptedFix: true,
          });
        }
      } else if (ar.roleFlags.isSubtitleAttr) {
        if (rowHasGreen) {
          issues.push({
            id: nextId("style_sub_green", ar.rowIndex),
            module: "style",
            ruleId: "style_wrong_green_subtitle",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "摘自 (Subtitle) 误标高亮绿",
            detail: `角色列为「${ar.effectiveCharacter}」，摘自出在字幕带上，不能标高亮绿色，应为白色底色`,
            originalText: ar.target,
            fixKind: "clear_row_green",
            acceptedFix: true,
          });
        }
      } else if (targetIsGreen) {
        issues.push({
          id: nextId("style_other_green", ar.rowIndex),
          module: "style",
          ruleId: "style_wrong_green_other",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "普通字幕行误标高亮绿",
          detail: `角色列为「${ar.effectiveCharacter || "空白"}」，非 Title/Caption 不应标高亮绿色`,
          originalText: ar.target,
          fixKind: "clear_row_green",
          acceptedFix: true,
        });
      } else if (!isNeutralFillRgb(ar.targetFillRgb)) {
        issues.push({
          id: nextId("style_fill", ar.rowIndex),
          module: "style",
          ruleId: "style_unexpected_fill",
          severity: "warn",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "目标列存在非标准底色",
          detail: `稿件只应保留高亮绿与白色两种行底色，当前底色为 #${ar.targetFillRgb}`,
          originalText: ar.target,
          fixKind: "clear_row_green",
          acceptedFix: false,
        });
      }
    }

    // Collect Bible mentions for sheet-level copyright reminder
    if (options.checkRichTextAndBibleNotice) {
      const combinedMeta = `${ar.effectiveFilter} ${ar.note}`;
      if (BIBLE_FILTER_RE.test(combinedMeta) && !ar.isContinuation) {
        bibleRows.push(`行 ${ar.excelRowNumber}(${ar.smartLineId}): ${ar.effectiveFilter || ar.note}`);
      }
    }

    if (!ar.target.trim()) continue;

    const effFilter = ar.effectiveFilter;
    const isChurchHymn = CHURCH_HYMN_RE.test(effFilter) || CHURCH_HYMN_RE.test(ar.note);
    const isHumanAnswer = HUMAN_ANSWER_RE.test(effFilter);
    const isMixedHint =
      !isChurchHymn &&
      (MIXED_EMBEDDED_RE.test(effFilter) || hasMixedRedRuns(ar.parentEnglishRichRuns));

    // Sub-feature 11: Rich-text mixed-style cell detection
    if (options.checkRichTextAndBibleNotice && isMixedHint) {
      const targetHasMixed = hasMixedRedRuns(ar.targetRichRuns);
      if (!targetHasMixed) {
        issues.push({
          id: nextId("style_rich", ar.rowIndex),
          module: "style",
          ruleId: "style_rich_text_check",
          severity: "warn",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "疑似局部混色（需人工核对局部深红加粗）",
          detail: `该行英文列或筛选列「${effFilter || "富文本混色"}」提示含局部引用，目标列当前为单一颜色，请确认是否需局部标深红1+加粗`,
          originalText: ar.target,
        });
      }
      continue;
    }

    // Sub-feature 10: Font color (#CC0000) & Bold check
    if (options.checkFontColorBold) {
      // Skip Title/Caption green screen graphics unless explicitly marked as God's-word title
      if (ar.roleFlags.shouldBeGreen && !/神话标题|神话诗歌标题|神话书名/i.test(effFilter)) {
        continue;
      }

      const targetIsRed = isDarkRedFontRgb(ar.targetFontRgb);
      const targetIsBold = ar.targetBold;

      const parentEnRed = isDarkRedFontRgb(ar.parentEnglishFontRgb);
      const parentEnRedBold = parentEnRed && ar.parentEnglishBold;
      const filterSaysGod = GOD_WORD_FILTER_RE.test(effFilter);

      let expectedGodStyle = false;
      if (isChurchHymn || isHumanAnswer) {
        expectedGodStyle = false;
      } else if (filterSaysGod) {
        expectedGodStyle = true;
      } else if (parentEnRedBold) {
        expectedGodStyle = true;
      } else if (ar.parentChineseBold && parentEnRed) {
        expectedGodStyle = true;
      }

      if (expectedGodStyle) {
        if (!targetIsRed && !targetIsBold) {
          issues.push({
            id: nextId("style_miss_god", ar.rowIndex),
            module: "style",
            ruleId: "style_missing_god_red_bold",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "漏标深红色1+加粗（神的话语/神话摘自）",
            detail: `依据筛选列「${effFilter || "英文/中文列红粗"}」，该行应为深红色1 (#${DARK_RED_HEX}) + 加粗，当前为黑色细体`,
            originalText: ar.target,
            fixKind: "set_target_god_style",
            acceptedFix: true,
          });
        } else if (!targetIsRed || !targetIsBold) {
          const curDesc = targetIsRed ? "深红色但未加粗" : "已加粗但非深红色1";
          issues.push({
            id: nextId("style_part_god", ar.rowIndex),
            module: "style",
            ruleId: "style_partial_red_bold",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "深红加粗样式不完整",
            detail: `该行应同时设置深红色1 (#${DARK_RED_HEX}) + 加粗，当前状态为「${curDesc}」`,
            originalText: ar.target,
            fixKind: "set_target_god_style",
            acceptedFix: true,
          });
        }
      } else {
        if (targetIsRed || targetIsBold) {
          const reason = isChurchHymn
            ? `筛选列标明为「${effFilter}」（教会诗歌/含教会诗歌标题应为黑色细体）`
            : isHumanAnswer
              ? "神话中人的回答/台词应为黑色细体"
              : "常规台词/非神的话语应为黑色细体";
          const curDesc =
            targetIsRed && targetIsBold
              ? "深红加粗"
              : targetIsRed
                ? `红色(#${ar.targetFontRgb})细体`
                : "黑色加粗";
          issues.push({
            id: nextId("style_wrong_god", ar.rowIndex),
            module: "style",
            ruleId: "style_wrong_red_bold",
            severity: "error",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: isChurchHymn ? "教会诗歌误标红/加粗" : "非神的话语误标红/加粗",
            detail: `${reason}，当前为「${curDesc}」`,
            originalText: ar.target,
            fixKind: "set_target_normal_style",
            acceptedFix: true,
          });
        }
      }
    }
  }

  if (options.checkRichTextAndBibleNotice && bibleRows.length > 0) {
    const preview = bibleRows.slice(0, 5).join("；");
    const suffix = bibleRows.length > 5 ? ` 等共 ${bibleRows.length} 处` : "";
    issues.push({
      id: "style_bible_copyright_global",
      module: "style",
      ruleId: "style_bible_copyright_notice",
      severity: "info",
      rowIndex: -1,
      excelRowNumber: 0,
      smartLineId: "全局",
      title: `本稿含圣经引用（${bibleRows.length} 处），请核对圣经版权署名`,
      detail: `请参照《各语种情况》确认是否需补充圣经署名/版权声明。命中：${preview}${suffix}`,
    });
  }

  return issues;
}
