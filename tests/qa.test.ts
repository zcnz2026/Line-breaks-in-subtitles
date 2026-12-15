import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GeminiPoolClient } from "../src/ai/gemini-client";
import { resolveLineBreakSpec } from "../src/linebreak/presets";
import type { ImportedSubtitleRow, ImportedSubtitleSheet } from "../src/linebreak/types";
import { parseXlsxToSubtitleWorkbook } from "../src/linebreak/xlsx-reader";
import { buildQaAppliedPlan } from "../src/qa/fix-plan";
import { cleanExtraSpacesSafe } from "../src/qa/format-rules";
import { extractQaBatchItemsFromRichGrid } from "../src/qa/qa-batch-master";
import { runSubtitleQaAudit } from "../src/qa/qa-runner";
import {
  getPinyinStrategyForLang,
  transliterateLineLocal,
} from "../src/qa/transliterator";
import { buildQaReportXlsxBytes } from "../src/qa/xlsx-qa-writer";
import { qaIssueMatchesFilter } from "../src/ui/qa-stage";

function makeSyntheticSheet(
  rowsInput: Array<{
    line?: string;
    role?: string;
    cn?: string;
    en?: string;
    target?: string;
    note?: string;
    filter?: string;
    targetFill?: string | null;
    targetFont?: string | null;
    targetBold?: boolean;
    targetFormula?: string | null;
    enFont?: string | null;
    enBold?: boolean;
    cnBold?: boolean;
  }>,
  sheetName = "TestSheet",
): ImportedSubtitleSheet {
  const rows: ImportedSubtitleRow[] = rowsInput.map((r, idx) => {
    const rawCells = [
      r.line ?? "",
      "",
      "",
      r.role ?? "",
      r.cn ?? "",
      r.en ?? "",
      r.target ?? "",
      r.note ?? "",
      r.filter ?? "",
    ];
    const cellFillRgb: Array<string | null> = [
      null, null, null, null, null, null, r.targetFill ?? null, null, null,
    ];
    const cellFontRgb: Array<string | null> = [
      null, null, null, null, null, r.enFont ?? null, r.targetFont ?? null, null, null,
    ];
    const cellBold = [
      false, false, false, false, Boolean(r.cnBold), Boolean(r.enBold), Boolean(r.targetBold), false, false,
    ];
    const cellFormulas: Array<string | null> = [
      null, null, null, null, null, null, r.targetFormula ?? null, null, null,
    ];
    return {
      rowIndex: idx,
      excelRowNumber: idx + 3,
      rawCells,
      cellFillRgb,
      cellFontRgb,
      cellBold,
      cellFormulas,
      isGreenHighlight: r.targetFill === "00FF00",
      isGrayHighlight: false,
    };
  });

  return {
    sheetName,
    frozenRowCount: 2,
    colWidths: [8, 8, 8, 12, 24, 24, 36, 16, 16],
    colHidden: Array(9).fill(false),
    headerRows: [
      ["", "", "", "", "", "", "", "", ""],
      ["Line", "In Time", "Out Time", "Character", "Chinese", "English", "Target Language", "备注", "筛选列"],
    ],
    headerFillRgb: [Array(9).fill(null), Array(9).fill(null)],
    headerFontRgb: [Array(9).fill(null), Array(9).fill(null)],
    headerBold: [Array(9).fill(false), Array(9).fill(true)],
    detectedFormulaCols: [],
    columnMap: {
      lineCol: 0,
      inTimeCol: 1,
      outTimeCol: 2,
      characterCol: 3,
      chineseCol: 4,
      englishCol: 5,
      targetCol: 6,
      citationCol: -1,
      noteCol: 7,
      filterCol: 8,
      audioCol: -1,
    },
    rows,
  };
}

describe("Subtitle QA Engine — Real Workbook Regression (测试稿.xlsx)", () => {
  const samplePath = path.resolve(process.cwd(), "录屏", "测试稿.xlsx");

  it("detects all known defects in 测试稿.xlsx and avoids false positives on legitimate split repeats", async () => {
    if (!fs.existsSync(samplePath)) return;
    const bytes = new Uint8Array(fs.readFileSync(samplePath));
    const wb = await parseXlsxToSubtitleWorkbook(bytes, "测试稿.xlsx");
    const sheet = wb.sheets["测试稿"];
    expect(sheet).toBeTruthy();

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("ro"),
      options: {
        runAiPart1LineBreak: false,
        runAiPart2Translation: false,
        generatePinyinCol: false,
      },
    });

    // 1. R96 (44 chars with @) -> fmt_short_has_at
    expect(
      report.issues.some((i) => i.excelRowNumber === 96 && i.ruleId === "fmt_short_has_at"),
    ).toBe(true);

    // 2. R105 (60 chars without @) -> fmt_long_missing_at error
    expect(
      report.issues.some(
        (i) => i.excelRowNumber === 105 && i.ruleId === "fmt_long_missing_at" && i.severity === "error",
      ),
    ).toBe(true);

    // 3. R38, R46, R136, R142 -> @ with spaces
    for (const rNum of [38, 46, 136, 142]) {
      expect(
        report.issues.some((i) => i.excelRowNumber === rNum && i.ruleId === "fmt_at_spaces"),
      ).toBe(true);
    }

    // 4. R26 (.@ starting lowercase) -> fmt_period_before_at error
    expect(
      report.issues.some(
        (i) => i.excelRowNumber === 26 && i.ruleId === "fmt_period_before_at" && i.severity === "error",
      ),
    ).toBe(true);

    // 5. All 13 Subtitle (摘自) rows wrongly green-highlighted -> style_wrong_green_subtitle
    const wrongSubGreen = report.issues.filter((i) => i.ruleId === "style_wrong_green_subtitle");
    expect(wrongSubGreen.length).toBe(13);

    // 6. R64~R70 Church Hymn (教会诗歌) wrongly colored dark red -> style_wrong_red_bold
    expect(
      report.issues.some((i) => i.excelRowNumber === 64 && i.ruleId === "style_wrong_red_bold"),
    ).toBe(true);

    // 7. R553 & R557 (legitimate split repeat of line 435 vs 438-1) -> NO false positive duplicate error!
    expect(
      report.issues.some(
        (i) => (i.excelRowNumber === 553 || i.excelRowNumber === 557) && i.ruleId === "int_duplicate_suspect",
      ),
    ).toBe(false);

    // 8. Export _已检查.xlsx and verify it parses cleanly as a 2-tab workbook
    const outXlsx = buildQaReportXlsxBytes(sheet, report);
    expect(outXlsx.byteLength).toBeGreaterThan(2000);
    const reparsed = await parseXlsxToSubtitleWorkbook(outXlsx, "测试稿_已检查.xlsx");
    expect(reparsed.sheetNames.length).toBe(2);
    expect(reparsed.sheetNames[1]).toBe("检查报告汇总");
  });
});

describe("Subtitle QA Engine — Module 1 Format & Hard Rules", () => {
  it("protects Thai internal double spaces while stripping leading/trailing spaces", async () => {
    expect(cleanExtraSpacesSafe("  สวัสดี  ครับ  ", "th")).toBe("สวัสดี  ครับ");
    expect(cleanExtraSpacesSafe("  Hello   world @ test  ", "en")).toBe("Hello world@test");

    const sheet = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "你好。谢谢。", en: "Hello. Thanks.", target: "สวัสดี  ครับ" },
      { line: "2", role: "Host", cn: "带首尾空格", en: "Edge spaces", target: " สวัสดี  ครับ " },
    ]);
    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("th"),
    });
    // Row 1 (excelRow 3) has ONLY legitimate Thai double space -> NOT flagged!
    expect(
      report.issues.some((i) => i.excelRowNumber === 3 && i.ruleId === "fmt_extra_spaces"),
    ).toBe(false);
    // Row 2 (excelRow 4) has leading/trailing spaces -> flagged, suggested text keeps internal double space!
    const r2Issue = report.issues.find((i) => i.excelRowNumber === 4 && i.ruleId === "fmt_extra_spaces");
    expect(r2Issue?.suggestedText).toBe("สวัสดี  ครับ");
    // Ruler-mode language skips regex engine automatically
    expect(report.regexSkippedRulerLang).toBe(true);
  });

  it("flags formulas, manual newlines on white rows, empty rows, .@ split rules, and preserves Line IDs", async () => {
    const sheet = makeSyntheticSheet([
      { line: "186", role: "Host", cn: "带公式", en: "Formula row", target: "Hello world.", targetFormula: "=VLOOKUP(A3,B:C,2,0)" },
      { line: "", role: "", cn: "", en: "", target: "" }, // Completely empty row -> delete without renumbering 187!
      { line: "187", role: "Host", cn: "手动换行", en: "Manual newline", target: "Line one\nLine two" },
      { line: "188", role: "Caption", cn: "图解换行合法", en: "Caption newline", target: "Title\nSubtitle", targetFill: "00FF00" },
      { line: "189", role: "Host", cn: "两完整短句", en: "Two short sentences.", target: "God is holy.@He loves man." },
      { line: "190", role: "Host", cn: "半句拼新句", en: "Fragment + clause,", target: "and then left.@When he arrived," },
      { line: "191", role: "Host", cn: "比例悬殊", en: "Unbalanced", target: "Short@This second line is much much longer than the first" },
    ]);

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("en"),
    });

    expect(report.issues.some((i) => i.excelRowNumber === 3 && i.ruleId === "fmt_target_formula")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 4 && i.ruleId === "fmt_empty_row")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 5 && i.ruleId === "fmt_manual_newline")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 6 && i.ruleId === "fmt_manual_newline")).toBe(false);
    expect(
      report.issues.some((i) => i.excelRowNumber === 7 && i.ruleId === "fmt_period_before_at" && i.severity === "info"),
    ).toBe(true);
    expect(
      report.issues.some((i) => i.excelRowNumber === 8 && i.ruleId === "fmt_period_before_at" && i.severity === "error"),
    ).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 9 && i.ruleId === "fmt_at_imbalance")).toBe(true);

    // Exported xlsx removes empty row 4 while preserving Line 186 and Line 187 untouched!
    const plan = buildQaAppliedPlan(sheet, report);
    expect(plan.deletedRowIndices.has(1)).toBe(true);
    const xlsxBytes = buildQaReportXlsxBytes(sheet, report);
    const outWb = await parseXlsxToSubtitleWorkbook(xlsxBytes, "out.xlsx");
    const outLines = outWb.sheets[outWb.sheetNames[0]].rows.map((r) => r.rawCells[0]);
    expect(outLines).toEqual(["186", "187", "188", "189", "190", "191"]);
  });
});

describe("Subtitle QA Engine — Module 2 Style & Module 3 Integrity & Diff", () => {
  it("inherits parent style onto continuation split rows and emits Bible copyright notice", async () => {
    const sheet = makeSyntheticSheet([
      {
        line: "10",
        role: "Anchor",
        cn: "神的话语长句",
        en: "God's words part 1 and part 2.",
        target: "Cuvintele lui Dumnezeu",
        filter: "《话・卷一》",
        enFont: "CC0000",
        enBold: true,
        targetFont: "CC0000",
        targetBold: true,
      },
      {
        // Continuation split row missing bold/red!
        target: "partea a doua.",
        targetFont: null,
        targetBold: false,
      },
      {
        line: "11",
        role: "Anchor",
        cn: "圣经经文",
        en: "John 3:16",
        target: "Ioan 3:16",
        filter: "新约圣经",
      },
    ]);

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("ro"),
    });

    // Continuation row (excelRow 4, smartLineId "10-1") inherits God's-word expectation -> flagged!
    const contIssue = report.issues.find(
      (i) => i.excelRowNumber === 4 && i.ruleId === "style_missing_god_red_bold",
    );
    expect(contIssue?.smartLineId).toBe("10-1");

    // Global Bible copyright notice present
    expect(report.issues.some((i) => i.ruleId === "style_bible_copyright_notice")).toBe(true);
  });

  it("catches number mismatch, real duplicate mis-paste, deleted letter, and swapped lines vs original", async () => {
    const original = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "三千人", en: "3,000 people were arrested.", target: "3.000 de oameni au fost arestați." },
      { line: "2", role: "Host", cn: "第二句", en: "Second sentence here.", target: "Astăzi vă prezentăm un reportaj." },
      { line: "3", role: "Host", cn: "第三句", en: "Third sentence here.", target: "A treia propoziție este aici." },
      { line: "4", role: "Host", cn: "第四句", en: "Fourth sentence here.", target: "A patra propoziție este aici." },
    ]);

    const finalDraft = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "三千人", en: "3,000 people were arrested.", target: "3.001 de oameni au fost arestați." }, // number mismatch!
      { line: "2", role: "Host", cn: "第二句", en: "Second sentence here.", target: "Astăzi vă prezentă@un reportaj." }, // deleted letter "m"!
      { line: "3", role: "Host", cn: "第三句", en: "Third sentence here.", target: "A patra propoziție este aici." }, // swapped with Line 4!
      { line: "4", role: "Host", cn: "第四句", en: "Fourth sentence here.", target: "A patra propoziție este aici." }, // real duplicate with Line 3!
    ]);

    const report = await runSubtitleQaAudit({
      sheet: finalDraft,
      langSpec: resolveLineBreakSpec("ro"),
      originalSheet: original,
    });

    expect(report.issues.some((i) => i.excelRowNumber === 3 && i.ruleId === "int_number_mismatch")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 4 && i.ruleId === "int_original_diff_text")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 5 && i.ruleId === "int_original_diff_order")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 6 && i.ruleId === "int_duplicate_suspect")).toBe(true);
  });
});

describe("Subtitle QA Engine — Module 4 Char-Mode Regex & Module 5 Pinyin & Module 6 AI", () => {
  it("runs character-mode punctuation & script-quote overrides cleanly", async () => {
    const sheet = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "全角逗号与弯引号", en: '"Hello," she said.', target: "“Hello”，she said." },
      { line: "2", role: "Host", cn: "菲语漏撇号", en: "'Cause of faith", target: "pag may pananampalataya" },
    ]);
    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("tl"),
    });
    expect(report.regexSkippedRulerLang).toBe(false);
    expect(report.issues.some((i) => i.excelRowNumber === 3 && i.ruleId === "regex_illegal_char")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 3 && i.ruleId === "regex_quote_override")).toBe(true);
    expect(report.issues.some((i) => i.excelRowNumber === 4 && i.ruleId === "regex_lang_special")).toBe(true);
  });

  it("transliterates Cyrillic/Korean offline 1-to-1 and complex scripts via Gemini without quote merging", async () => {
    expect(getPinyinStrategyForLang("ru")).toBe("local");
    expect(getPinyinStrategyForLang("th")).toBe("ai");
    expect(getPinyinStrategyForLang("es")).toBe("none");

    expect(transliterateLineLocal('"Бог@любовь"', "ru")).toBe('"Bog@lyubov\'"');
    expect(transliterateLineLocal("하나님", "ko")).toBe("hananim");

    // Mock Gemini client for Thai rows starting with straight double quotes `"`
    const mockGemini = {
      generateStructuredJson: async () => ({
        items: [
          { id: 0, pinyin: '"Phra Chao@rak manut"' },
          { id: 1, pinyin: 'Khob khun khrap' },
        ],
      }),
    } as unknown as GeminiPoolClient;

    const sheet = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "神爱世人", en: '"God loves man"', target: '"พระเจ้า@รักมนุษย์"' },
      { line: "2", role: "Host", cn: "谢谢", en: "Thank you", target: "ขอบคุณครับ" },
    ]);

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("th"),
      options: { generatePinyinCol: true },
      geminiClient: mockGemini,
    });

    expect(report.assist.pinyinEngine).toBe("gemini_batch");
    expect(report.assist.pinyinByRow[0]).toBe('"Phra Chao@rak manut"');
    expect(report.assist.pinyinByRow[1]).toBe("Khob khun khrap");
  });

  it("merges PART 1 + PART 2 into a single unified call per 220-screen chunk and enforces strict word-fidelity guardrail", async () => {
    let callNum = 0;
    const mockGemini = {
      generateStructuredJson: async () => {
        callNum += 1;
        return {
          part1Findings: [
            {
              rowIndex: 0,
              smartLineId: "1",
              severity: "error",
              issueType: "拆分固定搭配",
              reason: "不应把 Holy Spirit 拆在两行",
              suggestedText: "We saw the work of@the Holy Spirit.",
            },
            {
              rowIndex: 1,
              smartLineId: "2",
              severity: "warn",
              issueType: "擅改原文测试",
              reason: "测试改词保护",
              suggestedText: "Completely altered words@here.",
            },
          ],
          part2Findings: [
            {
              rowIndex: 1,
              smartLineId: "2",
              severity: "error",
              category: "missing_punct",
              reason: "英文句尾有句号，目标语漏句号",
              suggestedText: "Original sentence here.",
            },
          ],
        };
      },
    } as unknown as GeminiPoolClient;

    const sheet = makeSyntheticSheet([
      { line: "1", role: "Host", cn: "我们看见圣灵作工。", en: "We saw the work of the Holy Spirit.", target: "We saw the work of the Holy@Spirit." },
      { line: "2", role: "Host", cn: "第二句。", en: "Original sentence here.", target: "Original sentence here" },
    ]);

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("en"),
      options: { runAiPart1LineBreak: true, runAiPart2Translation: true },
      geminiClient: mockGemini,
    });

    // Both PART 1 + PART 2 merged into 1 single call!
    expect(callNum).toBe(1);

    const p1Safe = report.issues.find((i) => i.ruleId === "ai_part1_linebreak" && i.rowIndex === 0);
    expect(p1Safe?.fixKind).toBe("replace_target_text");
    expect(p1Safe?.acceptedFix).toBe(false);

    const p1Guarded = report.issues.find((i) => i.ruleId === "ai_part1_linebreak" && i.rowIndex === 1);
    expect(p1Guarded?.fixKind).toBeUndefined(); // Fidelity guardrail blocked word alteration!

    const p2 = report.issues.find((i) => i.ruleId === "ai_part2_translation" && i.rowIndex === 1);
    expect(p2?.title).toContain("句尾漏标点");

    // Verify full 630-row real workbook only consumes 3 merged calls instead of 28 calls!
    const realFile = path.resolve(process.cwd(), "录屏", "测试稿.xlsx");
    if (fs.existsSync(realFile)) {
      const realWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(realFile)), "测试稿.xlsx");
      let realCalls = 0;
      const realMock = {
        generateStructuredJson: async () => {
          realCalls += 1;
          return { part1Findings: [], part2Findings: [] };
        },
      } as unknown as GeminiPoolClient;
      await runSubtitleQaAudit({
        sheet: realWb.sheets[realWb.activeSheetName],
        langSpec: resolveLineBreakSpec("ro"),
        options: { runAiPart1LineBreak: true, runAiPart2Translation: true },
        geminiClient: realMock,
      });
      expect(realCalls).toBeLessThanOrEqual(3);
    }
  });

  it("extracts paired D-col original and J-col subtitle links from production supply master sheet", () => {
    const grid = [
      [{ text: "日期" }, { text: "类别" }, { text: "名字" }, { text: "可以录音的稿子" }, { text: "剪辑推字幕用的稿子" }],
      [
        { text: "20261114" },
        { text: "教会生活" },
        { text: "第40期" },
        { text: "原定稿", url: "https://docs.google.com/spreadsheets/d/ORIG_SHEET_ID_111/edit#gid=0" },
        { text: "罗语字幕-《第40期》断行稿", url: "https://docs.google.com/spreadsheets/d/SUB_SHEET_ID_222/edit#gid=12" },
      ],
    ];
    const items = extractQaBatchItemsFromRichGrid(grid, "11 罗语");
    expect(items.length).toBe(1);
    expect(items[0].langCode).toBe("ro");
    expect(items[0].originalUrl).toContain("ORIG_SHEET_ID_111");
    expect(items[0].subtitleUrl).toContain("SUB_SHEET_ID_222");
  });

  it("excludes already-fixed issues from error/warn/problems filters and counts only unfixed errors in row statusLabel", async () => {
    const sheet = makeSyntheticSheet([
      // Row 0: auto-fixed green highlight error only -> must NOT match "error" or "problems", MUST match "fixed"!
      { line: "1", role: "Title", cn: "栏目标题", en: "Show Title", target: "Titlu", targetFill: null },
      // Row 1: 1 auto-fixed green error + 1 unfixed AI error -> statusLabel must say "错×1 已修×1" (NOT "错×2 修×1")!
      { line: "2", role: "Caption", cn: "主播名", en: "Anchor Name", target: "Wu Han", targetFill: null },
    ]);

    const mockGemini = {
      generateStructuredJson: async () => ({
        part1Findings: [],
        part2Findings: [
          {
            rowIndex: 1,
            smartLineId: "2",
            severity: "error",
            category: "mistranslation",
            reason: "人名拼写错误",
            suggestedText: "Wu Han-corrected",
          },
        ],
      }),
    } as unknown as GeminiPoolClient;

    const report = await runSubtitleQaAudit({
      sheet,
      langSpec: resolveLineBreakSpec("ro"),
      options: { runAiPart1LineBreak: true, runAiPart2Translation: true },
      geminiClient: mockGemini,
    });

    const plan = buildQaAppliedPlan(sheet, report);
    const p0 = plan.patchesByRow.get(0)!;
    expect(p0.statusLabel).toBe("已自动修复");
    expect(p0.highestSeverity).toBe("ok");
    expect(p0.issues.some((i) => qaIssueMatchesFilter(i, "error", ""))).toBe(false);
    expect(p0.issues.some((i) => qaIssueMatchesFilter(i, "problems", ""))).toBe(false);
    expect(p0.issues.some((i) => qaIssueMatchesFilter(i, "fixed", ""))).toBe(true);

    const p1 = plan.patchesByRow.get(1)!;
    expect(p1.statusLabel).toBe("错×1 已修×1");
    expect(p1.highestSeverity).toBe("error");
    expect(p1.issues.some((i) => qaIssueMatchesFilter(i, "error", ""))).toBe(true);
    expect(p1.issues.some((i) => qaIssueMatchesFilter(i, "fixed", ""))).toBe(true);
  });
});
