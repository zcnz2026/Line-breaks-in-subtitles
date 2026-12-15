import type { ImportedSubtitleSheet, LineBreakLanguageSpec } from "../linebreak/types";
import { analyzeAndGroupSheetRows } from "./row-grouper";
import type { QaAnalyzedRow, QaIssue, QaOptions, QaRowGroup } from "./types";

const NO_SPACE_LANGS = new Set(["th", "my", "km", "lo", "ja"]);

/** Convert regional script digits (Burmese, Arabic, Devanagari, Thai, Khmer, Lao, Fullwidth) to ASCII 0-9 */
export function normalizeRegionalDigits(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x1040 && cp <= 0x1049) out += String(cp - 0x1040); // Burmese
    else if (cp >= 0x0660 && cp <= 0x0669) out += String(cp - 0x0660); // Arabic-Indic
    else if (cp >= 0x06f0 && cp <= 0x06f9) out += String(cp - 0x06f0); // Extended Arabic-Indic
    else if (cp >= 0x0966 && cp <= 0x096f) out += String(cp - 0x0966); // Devanagari
    else if (cp >= 0x0e50 && cp <= 0x0e59) out += String(cp - 0x0e50); // Thai
    else if (cp >= 0x17e0 && cp <= 0x17e9) out += String(cp - 0x17e0); // Khmer
    else if (cp >= 0x0ed0 && cp <= 0x0ed9) out += String(cp - 0x0ed0); // Lao
    else if (cp >= 0xff10 && cp <= 0xff19) out += String(cp - 0xff10); // Fullwidth
    else out += ch;
  }
  return out;
}

const ROMAN_SMALL_MAP: Record<string, string> = {
  I: "1",
  II: "2",
  III: "3",
  IV: "4",
  V: "5",
  VI: "6",
  VII: "7",
  VIII: "8",
  IX: "9",
  X: "10",
};

const EN_WORD_NUMBERS: Record<string, string> = {
  zero: "0",
  one: "1",
  once: "1",
  first: "1",
  two: "2",
  twice: "2",
  second: "2",
  three: "3",
  third: "3",
  four: "4",
  fourth: "4",
  five: "5",
  fifth: "5",
  six: "6",
  sixth: "6",
  seven: "7",
  seventh: "7",
  eight: "8",
  eighth: "8",
  nine: "9",
  ninth: "9",
  ten: "10",
  tenth: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
  hundred: "100",
  thousand: "1000",
};

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function canonicalizeNumToken(raw: string): string {
  // Remove thousands grouping commas/periods/spaces like "3,000" or "3.000"
  let s = raw.replace(/[,.\s](?=\d{3}(?:\D|$))/g, "");
  // Strip leading zeros on pure integers ("016" -> "16")
  if (/^0+\d+$/.test(s)) {
    s = s.replace(/^0+/, "");
  }
  return s;
}

export function extractDigitsFromText(text: string): string[] {
  const norm = normalizeRegionalDigits(text);
  const matches = norm.match(/\d+(?:[.,]\d+)*/g) ?? [];
  return matches.map(canonicalizeNumToken);
}

function extractExpandedNumbersForReference(text: string): Set<string> {
  const set = new Set<string>(extractDigitsFromText(text));
  const norm = normalizeRegionalDigits(text);

  // Roman numerals commonly used in Part/Vol headers (e.g. "Partea a III-a", "Vol. II")
  for (const m of norm.matchAll(/\b(VIII|VII|III|IV|IX|VI|II|I|V|X)\b/g)) {
    const val = ROMAN_SMALL_MAP[m[1]];
    if (val) set.add(val);
  }

  // English number words ("Part Three" -> "3", "twice" -> "2")
  for (const m of norm.toLowerCase().matchAll(/\b([a-z]+)\b/g)) {
    const val = EN_WORD_NUMBERS[m[1]];
    if (val) set.add(val);
  }

  // Simple Chinese numerals ("卷三" -> "3", "十二" -> "12", "二十七" -> "27", "三千" -> "3000")
  for (const m of norm.matchAll(/[一二两三四五六七八九]?[十百千万][一二两三四五六七八九]?|[一二两三四五六七八九]/g)) {
    const tok = m[0];
    if (tok.length === 1 && tok in CN_DIGIT_MAP) {
      set.add(String(CN_DIGIT_MAP[tok]));
    } else if (tok === "十") {
      set.add("10");
    } else if (/^[一二两三四五六七八九]?十[一二两三四五六七八九]?$/.test(tok)) {
      const [l, r] = tok.split("十");
      const tens = l ? (CN_DIGIT_MAP[l] ?? 1) : 1;
      const ones = r ? (CN_DIGIT_MAP[r] ?? 0) : 0;
      set.add(String(tens * 10 + ones));
    } else if (/^[一二两三四五六七八九][百千万]$/.test(tok)) {
      const base = CN_DIGIT_MAP[tok[0]] ?? 1;
      const mult = tok[1] === "百" ? 100 : tok[1] === "千" ? 1000 : 10000;
      set.add(String(base * mult));
    }
  }

  return set;
}

function normCompareSentence(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, " ")
    .trim();
}

function wordOverlapRatio(a: string, b: string): number {
  const wa = new Set(normCompareSentence(a).split(/\s+/).filter(Boolean));
  const wb = new Set(normCompareSentence(b).split(/\s+/).filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) {
    if (wb.has(w)) shared += 1;
  }
  return shared / Math.min(wa.size, wb.size);
}

function isSourceSemanticallyCovered(
  groupA: QaRowGroup,
  groupB: QaRowGroup,
  rowAIsCont: boolean,
  rowBIsCont: boolean,
): boolean {
  const enA = normCompareSentence(groupA.english);
  const enB = normCompareSentence(groupB.english);
  const cnA = normCompareSentence(groupA.chinese);
  const cnB = normCompareSentence(groupB.chinese);

  if (enA && enB && enA === enB) return true;
  if (cnA && cnB && cnA === cnB) return true;

  // Continuation row often matches a shorter standalone row whose CN/EN is a clause inside the parent row
  if (rowAIsCont || rowBIsCont) {
    if (enA && enB && (enA.includes(enB) || enB.includes(enA) || wordOverlapRatio(enA, enB) >= 0.72)) {
      return true;
    }
    if (cnA && cnB) {
      const cnAFlat = cnA.replace(/\s+/g, "");
      const cnBFlat = cnB.replace(/\s+/g, "");
      if (cnAFlat.length >= 4 && cnBFlat.length >= 4 && (cnAFlat.includes(cnBFlat) || cnBFlat.includes(cnAFlat))) {
        return true;
      }
    }
  }
  return false;
}

function normalizeForDiff(text: string, isSpaceDelimited: boolean): string {
  let s = (text || "").replace(/\r\n/g, "\n").replace(/\n+/g, isSpaceDelimited ? " " : "");
  s = s.replace(/\s*@\s*/g, isSpaceDelimited ? " " : "");
  if (isSpaceDelimited) {
    s = s.replace(/[ \t]{2,}/g, " ");
  }
  return s.trim();
}

function describeFirstDiff(orig: string, curr: string): string {
  const minLen = Math.min(orig.length, curr.length);
  let start = 0;
  while (start < minLen && orig[start] === curr[start]) start += 1;

  let endOrig = orig.length - 1;
  let endCurr = curr.length - 1;
  while (endOrig >= start && endCurr >= start && orig[endOrig] === curr[endCurr]) {
    endOrig -= 1;
    endCurr -= 1;
  }

  const origSnippet = orig.slice(Math.max(0, start - 10), Math.min(orig.length, endOrig + 11));
  const currSnippet = curr.slice(Math.max(0, start - 10), Math.min(curr.length, endCurr + 11));
  const removed = orig.slice(start, endOrig + 1);
  const added = curr.slice(start, endCurr + 1);

  if (removed && !added) {
    return `缺失「${removed}」（原稿: …${origSnippet}… → 现稿: …${currSnippet}…）`;
  }
  if (!removed && added) {
    return `多出「${added}」（原稿: …${origSnippet}… → 现稿: …${currSnippet}…）`;
  }
  return `差异「${removed}」→「${added}」（原稿: …${origSnippet}… → 现稿: …${currSnippet}…）`;
}

/**
 * Module 3: Data integrity & cross-table verification (3 sub-features):
 * 12. Number consistency (CN / EN / Target anchored on merged foreign groups)
 * 13. Duplicate / mis-pasted content check (after merging split continuation rows)
 * 14. Final script vs original pre-linebreak script diff (deleted chars/words & row swap)
 */
export function runIntegrityRules(
  analyzedRows: QaAnalyzedRow[],
  groups: QaRowGroup[],
  spec: LineBreakLanguageSpec,
  options: QaOptions,
  originalSheet?: ImportedSubtitleSheet | null,
): QaIssue[] {
  const issues: QaIssue[] = [];
  let seq = 0;
  const nextId = (prefix: string, rIdx: number) => `${prefix}_${rIdx}_${++seq}`;
  const isSpaceDelimited = !NO_SPACE_LANGS.has(spec.code);

  // Sub-feature 12: Number consistency check (anchored on target language groups)
  if (options.checkNumbers) {
    for (const g of groups) {
      if (!g.combinedTargetNoAt) continue;
      const tgtDigits = extractDigitsFromText(g.combinedTargetNoAt);
      const enDigits = extractDigitsFromText(g.english);
      const cnDigits = extractDigitsFromText(g.chinese);

      if (tgtDigits.length === 0 && enDigits.length === 0 && cnDigits.length === 0) {
        continue;
      }

      const tgtExpanded = extractExpandedNumbersForReference(g.combinedTargetNoAt);
      const refExpanded = new Set<string>([
        ...extractExpandedNumbersForReference(g.english),
        ...extractExpandedNumbersForReference(g.chinese),
      ]);

      const missingInRef = tgtDigits.filter((d) => !refExpanded.has(d));
      const missingInTgt = enDigits.filter((d) => !tgtExpanded.has(d));

      if (missingInRef.length > 0 || missingInTgt.length > 0) {
        const parts: string[] = [];
        if (missingInRef.length > 0) {
          parts.push(`外文含数字 [${missingInRef.join(", ")}] 未在中/英文中出现`);
        }
        if (missingInTgt.length > 0) {
          parts.push(`英文含数字 [${missingInTgt.join(", ")}] 未在外文中出现`);
        }
        const hasMultiDigitError =
          missingInRef.some((d) => d.length >= 2) || missingInTgt.some((d) => d.length >= 2);
        issues.push({
          id: nextId("int_num", g.parentRow.rowIndex),
          module: "integrity",
          ruleId: "int_number_mismatch",
          severity: hasMultiDigitError ? "error" : "warn",
          rowIndex: g.parentRow.rowIndex,
          excelRowNumber: g.parentRow.excelRowNumber,
          smartLineId: g.smartBaseLineId,
          title: "数字核对不一致",
          detail: `${parts.join("；")}（中文: ${g.chinese.slice(0, 40)} | 英文: ${g.english.slice(0, 50)}）`,
          originalText: g.combinedTargetNoAt,
        });
      }
    }
  }

  // Sub-feature 13: Duplicate / mis-pasted content check
  if (options.checkDuplicates) {
    const groupById = new Map<number, QaRowGroup>();
    for (const g of groups) groupById.set(g.groupId, g);

    const byTargetText = new Map<string, QaAnalyzedRow[]>();
    for (const ar of analyzedRows) {
      if (ar.isCompletelyEmpty) continue;
      const key = ar.target.trim().toLowerCase();
      if (!key || key.length < 2) continue;
      const list = byTargetText.get(key) ?? [];
      list.push(ar);
      byTargetText.set(key, list);
    }

    for (const [, dupRows] of byTargetText) {
      if (dupRows.length < 2) continue;
      // Compare each subsequent occurrence against earlier occurrences in this duplicate bucket
      const first = dupRows[0];
      const firstGroup = groupById.get(first.groupId);
      if (!firstGroup) continue;

      for (let i = 1; i < dupRows.length; i += 1) {
        const cur = dupRows[i];
        const curGroup = groupById.get(cur.groupId);
        if (!curGroup) continue;

        // Same group repeated? (e.g. accidentally pasted same line into continuation)
        if (curGroup.groupId === firstGroup.groupId) {
          issues.push({
            id: nextId("int_dup_same", cur.rowIndex),
            module: "integrity",
            ruleId: "int_duplicate_suspect",
            severity: "error",
            rowIndex: cur.rowIndex,
            excelRowNumber: cur.excelRowNumber,
            smartLineId: cur.smartLineId,
            title: "同句拆屏内容重复粘贴",
            detail: `与第 ${first.excelRowNumber} 行（${first.smartLineId}）内容完全相同，疑似分屏时贴重`,
            originalText: cur.target,
          });
          continue;
        }

        // Check whether ANY earlier occurrence has semantically matching CN/EN source
        let covered = false;
        for (let j = 0; j < i; j += 1) {
          const prev = dupRows[j];
          const prevGroup = groupById.get(prev.groupId);
          if (
            prevGroup &&
            isSourceSemanticallyCovered(prevGroup, curGroup, prev.isContinuation, cur.isContinuation)
          ) {
            covered = true;
            break;
          }
        }

        if (!covered) {
          issues.push({
            id: nextId("int_dup", cur.rowIndex),
            module: "integrity",
            ruleId: "int_duplicate_suspect",
            severity: "error",
            rowIndex: cur.rowIndex,
            excelRowNumber: cur.excelRowNumber,
            smartLineId: cur.smartLineId,
            title: "疑似贴错内容（外文重复但中英文不同）",
            detail: `与第 ${first.excelRowNumber} 行（${first.smartLineId}）外文完全一致，但对应英文不同（前:「${firstGroup.english.slice(0, 40)}」 vs 本行:「${curGroup.english.slice(0, 40)}」）`,
            originalText: cur.target,
          });
        }
      }
    }
  }

  // Sub-feature 14: Final script vs Original pre-linebreak script diff
  if (options.checkOriginalDiff && originalSheet) {
    const origGrouped = analyzeAndGroupSheetRows(originalSheet, isSpaceDelimited);
    const origByLineId = new Map<string, QaRowGroup>();
    const origByNormText = new Map<string, QaRowGroup[]>();

    for (const og of origGrouped.groups) {
      if (og.parentRow.normalizedLineId) {
        origByLineId.set(og.parentRow.normalizedLineId, og);
      }
      const normT = normalizeForDiff(og.combinedTargetNoAt, isSpaceDelimited);
      if (normT) {
        const arr = origByNormText.get(normT) ?? [];
        arr.push(og);
        origByNormText.set(normT, arr);
      }
    }

    const matchedOrigLineIds = new Set<string>();

    for (let idx = 0; idx < groups.length; idx += 1) {
      const g = groups[idx];
      const lineId = g.parentRow.normalizedLineId;
      const origGroup = lineId ? origByLineId.get(lineId) : origGrouped.groups[idx];
      if (!origGroup) continue;
      if (lineId) matchedOrigLineIds.add(lineId);

      const normFinal = normalizeForDiff(g.combinedTargetNoAt, isSpaceDelimited);
      const normOrig = normalizeForDiff(origGroup.combinedTargetNoAt, isSpaceDelimited);
      if (!normOrig && !normFinal) continue;
      if (normFinal === normOrig) continue;

      // Check if normFinal matches a DIFFERENT line in original script (row swap / 串位!)
      const swappedCandidates = origByNormText.get(normFinal)?.filter(
        (cand) => cand.smartBaseLineId !== origGroup.smartBaseLineId,
      );
      if (swappedCandidates && swappedCandidates.length > 0) {
        const matchLine = swappedCandidates[0].smartBaseLineId;
        issues.push({
          id: nextId("int_swap", g.parentRow.rowIndex),
          module: "integrity",
          ruleId: "int_original_diff_order",
          severity: "error",
          rowIndex: g.parentRow.rowIndex,
          excelRowNumber: g.parentRow.excelRowNumber,
          smartLineId: g.smartBaseLineId,
          title: "原稿对比发现疑似串位",
          detail: `本行（Line ${g.smartBaseLineId}）合并去@后的外文与原定稿 Line ${matchLine} 完全一致，疑似插行或粘贴错位`,
          originalText: g.combinedTargetNoAt,
          suggestedText: origGroup.combinedTargetNoAt,
        });
        continue;
      }

      const diffDesc = describeFirstDiff(normOrig, normFinal);
      issues.push({
        id: nextId("int_diff", g.parentRow.rowIndex),
        module: "integrity",
        ruleId: "int_original_diff_text",
        severity: "error",
        rowIndex: g.parentRow.rowIndex,
        excelRowNumber: g.parentRow.excelRowNumber,
        smartLineId: g.smartBaseLineId,
        title: "与原定稿文字不一致（疑似漏字/误改）",
        detail: diffDesc,
        originalText: normFinal,
        suggestedText: normOrig,
      });
    }

    // Check lines present in original script but missing in final script
    for (const [lineId, og] of origByLineId) {
      if (!matchedOrigLineIds.has(lineId) && og.combinedTargetNoAt.trim()) {
        issues.push({
          id: `int_missing_${lineId}`,
          module: "integrity",
          ruleId: "int_original_diff_missing",
          severity: "warn",
          rowIndex: -1,
          excelRowNumber: 0,
          smartLineId: `原Line ${lineId}`,
          title: `原定稿 Line ${lineId} 在现稿中缺失`,
          detail: `原定稿文本：「${og.combinedTargetNoAt.slice(0, 80)}」（如为有意删除如“阿们”，人工确认即可）`,
          originalText: og.combinedTargetNoAt,
        });
      }
    }
  }

  return issues;
}
