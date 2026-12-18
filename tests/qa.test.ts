import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GeminiBatchTimeoutError,
  GeminiPoolClient,
} from "../src/ai/gemini-client";
import { resolveLineBreakSpec } from "../src/linebreak/presets";
import type { ImportedSubtitleRow, ImportedSubtitleSheet } from "../src/linebreak/types";
import { parseXlsxToSubtitleWorkbook } from "../src/linebreak/xlsx-reader";
import {
  QA_AI_MIN_SPLIT_SCREENS,
  resolveQaAiBatchSize,
  runAiDualStageReview,
} from "../src/qa/ai-reviewer";
import { buildQaAppliedPlan } from "../src/qa/fix-plan";
import { cleanExtraSpacesSafe } from "../src/qa/format-rules";
import { extractQaBatchItemsFromRichGrid } from "../src/qa/qa-batch-master";
import {
  assessSubtitleLineBreakReadiness,
  pickBestQaTabId,
} from "../src/qa/readiness";
import { runSubtitleQaAudit } from "../src/qa/qa-runner";
import { analyzeAndGroupSheetRows } from "../src/qa/row-grouper";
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

    // Verify full ~630-row real workbook uses safe merged dual-stage chunks (instead of 28+ separate 2-stage calls or timeout-prone 220-screen chunks)
    const realFile = path.resolve(process.cwd(), "录屏", "测试稿.xlsx");
    if (fs.existsSync(realFile)) {
      const realWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(realFile)), "测试稿.xlsx");
      const realSheet = realWb.sheets[realWb.activeSheetName];
      const expectedBatch = resolveQaAiBatchSize({ combinedMode: true, thinkingLevel: "high" });
      let realCalls = 0;
      const realMock = {
        generateStructuredJson: async () => {
          realCalls += 1;
          return { part1Findings: [], part2Findings: [] };
        },
      } as unknown as GeminiPoolClient;
      await runSubtitleQaAudit({
        sheet: realSheet,
        langSpec: resolveLineBreakSpec("ro"),
        options: { runAiPart1LineBreak: true, runAiPart2Translation: true },
        geminiClient: realMock,
      });
      const expectedMaxCalls = Math.ceil(realSheet.rows.length / expectedBatch) + 2;
      expect(realCalls).toBeGreaterThanOrEqual(4);
      expect(realCalls).toBeLessThanOrEqual(expectedMaxCalls);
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

    // Recommended B-col 原底稿 + C-col 断行稿 layout (both with header and headerless row-1 data)
    const bcGrid = [
      [{ text: "名称" }, { text: "原底稿" }, { text: "断行稿" }],
      [
        { text: "法语-第40期" },
        { text: "https://docs.google.com/spreadsheets/d/FR_ORIG_SHEET_001/edit" },
        { text: "https://docs.google.com/spreadsheets/d/FR_SUB_SHEET_002/edit" },
      ],
    ];
    const bcItems = extractQaBatchItemsFromRichGrid(bcGrid);
    expect(bcItems.length).toBe(1);
    expect(bcItems[0].label).toBe("法语-第40期");
    expect(bcItems[0].langCode).toBe("fr");
    expect(bcItems[0].originalUrl).toContain("FR_ORIG_SHEET_001");
    expect(bcItems[0].subtitleUrl).toContain("FR_SUB_SHEET_002");

    // Headerless 3-column sheet starting directly at row 1 (A=name, B=原底稿, C=断行稿)
    const headerlessGrid = [
      [
        { text: "美西语-39期" },
        { text: "https://docs.google.com/spreadsheets/d/ES_ORIG_SHEET_101/edit" },
        { text: "https://docs.google.com/spreadsheets/d/ES_SUB_SHEET_102/edit" },
      ],
      [
        { text: "意语-39期" },
        { text: "" },
        { text: "https://docs.google.com/spreadsheets/d/IT_SUB_SHEET_202/edit" },
      ],
    ];
    const hlItems = extractQaBatchItemsFromRichGrid(headerlessGrid);
    expect(hlItems.length).toBe(2);
    expect(hlItems[0].label).toBe("美西语-39期");
    expect(hlItems[0].langCode).toBe("es");
    expect(hlItems[0].originalUrl).toContain("ES_ORIG_SHEET_101");
    expect(hlItems[0].subtitleUrl).toContain("ES_SUB_SHEET_102");
    expect(hlItems[1].label).toBe("意语-39期");
    expect(hlItems[1].langCode).toBe("it");
    expect(hlItems[1].originalUrl).toBe("");
    expect(hlItems[1].subtitleUrl).toContain("IT_SUB_SHEET_202");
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

  it("adapts QA AI batch size across thinking levels, models, modes, and pool size", () => {
    expect(
      resolveQaAiBatchSize({
        model: "gemini-4-hydrogen",
        thinkingLevel: "high",
        combinedMode: true,
        keyCount: 38,
      }),
    ).toBe(60);
    expect(
      resolveQaAiBatchSize({
        model: "gemini-4-hydrogen",
        thinkingLevel: "xhigh",
        combinedMode: true,
        keyCount: 38,
      }),
    ).toBe(45);
    expect(
      resolveQaAiBatchSize({
        model: "gemini-4-hydrogen",
        thinkingLevel: "medium",
        combinedMode: true,
        keyCount: 38,
      }),
    ).toBe(80);
    expect(
      resolveQaAiBatchSize({
        model: "gemini-4-hydrogen",
        thinkingLevel: "high",
        combinedMode: false,
        keyCount: 38,
      }),
    ).toBe(80);
    // Single free 20-RPD key widens slightly (+20) without exceeding 100
    expect(
      resolveQaAiBatchSize({
        model: "gemini-4-hydrogen",
        thinkingLevel: "high",
        combinedMode: true,
        keyCount: 1,
        hasAnyPaidKey: false,
      }),
    ).toBe(80);
    expect(resolveQaAiBatchSize({ model: "gemma-4-31b-it", combinedMode: true })).toBe(25);
    expect(resolveQaAiBatchSize({ providerMode: "openai_compatible" })).toBe(40);
    expect(resolveQaAiBatchSize({ customBatchSize: 75 })).toBe(75);
    expect(resolveQaAiBatchSize({ customBatchSize: 500 })).toBe(180);
  });

  it("auto-splits oversized QA chunks on GeminiBatchTimeoutError and preserves findings order", async () => {
    const rows = Array.from({ length: 60 }, (_, idx) => ({
      line: String(idx + 1),
      role: "Host",
      cn: `中文句子 ${idx + 1}`,
      en: `English sentence ${idx + 1}.`,
      target: `Oración en español número ${idx + 1}.`,
    }));
    const sheet = makeSyntheticSheet(rows);
    const spec = resolveLineBreakSpec("es");
    const { analyzedRows, groups } = analyzeAndGroupSheetRows(sheet);

    const seenRowCounts: number[] = [];
    const seenMaxTimeouts: Array<number | undefined> = [];
    const mockClient = {
      primaryModel: "gemini-4-hydrogen",
      activeThinkingLevel: "high",
      hasCustomFetch: true,
      keyCount: 5,
      hasAnyPaidKey: false,
      configuredBatchSize: 0,
      recommendedConcurrency: 1,
      generateStructuredJson: async (
        input: { userPrompt: string },
        opts?: { maxConsecutiveTimeouts?: number },
      ) => {
        const matches = [...input.userPrompt.matchAll(/row=(\d+)/g)].map((m) => Number(m[1]));
        seenRowCounts.push(matches.length);
        seenMaxTimeouts.push(opts?.maxConsecutiveTimeouts);
        // Simulate timeout whenever a chunk has > 30 screens
        if (matches.length > 30) {
          throw new GeminiBatchTimeoutError("simulated timeout", 2);
        }
        // Return a finding on the first row of each succeeded half
        return {
          part1Findings: [],
          part2Findings: [
            {
              rowIndex: matches[0],
              smartLineId: String(matches[0] + 1),
              severity: "warn",
              category: "missing_punct",
              reason: `发现于 row ${matches[0]}`,
              suggestedText: "",
            },
          ],
        };
      },
    } as unknown as GeminiPoolClient;

    const issues = await runAiDualStageReview({
      geminiClient: mockClient,
      spec,
      groups,
      analyzedRows,
      runPart1: true,
      runPart2: true,
      batchSizeOverride: 60,
    });

    expect(seenRowCounts).toEqual([60, 30, 30]);
    expect(seenMaxTimeouts[0]).toBe(2);
    expect(issues.map((i) => i.rowIndex)).toEqual([0, 30]);

    // Verify smallest chunk (<= QA_AI_MIN_SPLIT_SCREENS) omits maxConsecutiveTimeouts for persistent retry
    let smallChunkMaxTimeouts: number | undefined = 999;
    await runAiDualStageReview({
      geminiClient: {
        ...mockClient,
        generateStructuredJson: async (_i: unknown, opts?: { maxConsecutiveTimeouts?: number }) => {
          smallChunkMaxTimeouts = opts?.maxConsecutiveTimeouts;
          return { part1Findings: [], part2Findings: [] };
        },
      } as unknown as GeminiPoolClient,
      spec,
      groups: groups.slice(0, QA_AI_MIN_SPLIT_SCREENS),
      analyzedRows,
      runPart1: true,
      runPart2: true,
      batchSizeOverride: 60,
    });
    expect(smallChunkMaxTimeouts).toBeUndefined();
  });

  it("streams Gemini SSE with includeThoughts, ignores thought text, and falls back to unary on 403 block", async () => {
    const encoder = new TextEncoder();
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const sseClient = new GeminiPoolClient({
      apiKeys: ["AIzaSyStreamTestKey00000000000001"],
      model: "gemini-4-hydrogen",
      thinkingLevel: "high",
      rotation: "round_robin",
      fetchFn: async (url, init) => {
        seenUrls.push(String(url));
        seenBodies.push(JSON.parse(String(init?.body || "{}")));
        const ssePayload = [
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: "thinking step 1..." }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"part1Findings":' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"rowIndex":2}]}' }] } }], usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: 50, candidatesTokenCount: 12 } })}\n\n`,
        ];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // Split mid-line across chunks to verify SSE buffering
            const joined = ssePayload.join("");
            controller.enqueue(encoder.encode(joined.slice(0, 60)));
            controller.enqueue(encoder.encode(joined.slice(60, 140)));
            controller.enqueue(encoder.encode(joined.slice(140)));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      },
    });

    const out = await sseClient.generateStructuredJson<{ part1Findings: Array<{ rowIndex: number }> }>(
      { systemInstruction: "sys", userPrompt: "audit rows", jsonSchema: { type: "object" } },
      { preferStream: true },
    );
    expect(out.part1Findings).toEqual([{ rowIndex: 2 }]);
    expect(seenUrls[0]).toContain(":streamGenerateContent?alt=sse");
    const genCfg = seenBodies[0].generationConfig as { thinkingConfig?: { includeThoughts?: boolean } };
    expect(genCfg.thinkingConfig?.includeThoughts).toBe(true);

    // Fallback to unary :generateContent when StreamGenerateContent method is blocked with 403
    const fbUrls: string[] = [];
    const fallbackClient = new GeminiPoolClient({
      apiKeys: ["AIzaSyStreamFallbackKey0000000002"],
      model: "gemini-4-hydrogen",
      thinkingLevel: "high",
      rotation: "round_robin",
      fetchFn: async (url) => {
        const u = String(url);
        fbUrls.push(u);
        if (u.includes(":streamGenerateContent")) {
          return new Response(
            JSON.stringify({ error: { message: "method StreamGenerateContent are blocked" } }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const fbOut = await fallbackClient.generateStructuredJson<{ ok: boolean }>(
      { systemInstruction: "sys", userPrompt: "audit rows", jsonSchema: { type: "object" } },
      { preferStream: true },
    );
    expect(fbOut).toEqual({ ok: true });
    expect(fbUrls.length).toBe(2);
    expect(fbUrls[0]).toContain(":streamGenerateContent");
    expect(fbUrls[1]).toContain(":generateContent");
  });

  it("throws GeminiBatchTimeoutError after maxConsecutiveTimeouts instead of draining the whole key pool", async () => {
    const calledKeys: string[] = [];
    const timeoutClient = new GeminiPoolClient({
      apiKeys: [
        "AIzaSyTimeoutKey0000000000000001",
        "AIzaSyTimeoutKey0000000000000002",
        "AIzaSyTimeoutKey0000000000000003",
        "AIzaSyTimeoutKey0000000000000004",
      ],
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      timeoutMs: 30,
      persistentRetryOnTransient: true,
      fetchFn: async (_url, init) => {
        const h = init?.headers as Record<string, string>;
        calledKeys.push(h["x-goog-api-key"] || "");
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });

    await expect(
      timeoutClient.generateStructuredJson(
        { systemInstruction: "sys", userPrompt: "huge prompt", jsonSchema: { type: "object" } },
        { maxConsecutiveTimeouts: 2 },
      ),
    ).rejects.toBeInstanceOf(GeminiBatchTimeoutError);
    expect(calledKeys.length).toBe(2);
  });

  it("defers a key cooled mid-round by another worker when fresher keys remain", async () => {
    const attemptOrder: string[] = [];
    let client!: GeminiPoolClient;
    client = new GeminiPoolClient({
      apiKeys: [
        "AIzaSyStampedeKey000000000000001",
        "AIzaSyStampedeKey000000000000002",
        "AIzaSyStampedeKey000000000000003",
      ],
      model: "gemini-4-hydrogen",
      rotation: "failover",
      fetchFn: async (_url, init) => {
        const h = init?.headers as Record<string, string>;
        const k = h["x-goog-api-key"] || "";
        attemptOrder.push(k);
        if (k.endsWith("001")) {
          // Simulate a concurrent worker putting key #2 into cooldown AFTER this round already started
          const internals = client as unknown as { rateLimitedUntil: Map<string, number> };
          internals.rateLimitedUntil.set("AIzaSyStampedeKey000000000000002", Date.now() + 15_000);
          return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ key: k }) }] } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const res = await client.generateStructuredJson<{ key: string }>({
      systemInstruction: "sys",
      userPrompt: "test",
      jsonSchema: { type: "object" },
    });
    expect(res.key).toBe("AIzaSyStampedeKey000000000000003");
    expect(attemptOrder).toEqual([
      "AIzaSyStampedeKey000000000000001",
      "AIzaSyStampedeKey000000000000003",
    ]);
  });

  it("picks *_已断行 / 成品 over default #gid=0 raw tabs and detects unbroken raw scripts accurately", () => {
    const tabs = [
      { sheetId: 0, title: "印尼语" },
      { sheetId: 101, title: "印尼语_已断行" },
      { sheetId: 202, title: "成品" },
      { sheetId: 303, title: "印尼语_已断行_已检查" },
    ];
    // Default #gid=0 pointing at raw source tab should automatically prefer *_已断行
    expect(pickBestQaTabId(tabs, 0)).toBe(101);
    // Explicit #gid=202 pointing at 成品 should be honored
    expect(pickBestQaTabId(tabs, 202)).toBe(202);
    // When no broken tab exists, honor urlGid
    expect(pickBestQaTabId([{ sheetId: 0, title: "Script" }, { sheetId: 5, title: "Notes" }], 0)).toBe(0);

    const esSpec = resolveLineBreakSpec("es");
    // Unbroken raw sheet: 0 '@' and 8 long lines > 49 chars -> must flag as unbroken!
    const unbrokenSheet = makeSyntheticSheet(
      Array.from({ length: 12 }, (_, i) => ({
        line: String(i + 1),
        role: "Host",
        target:
          i < 8
            ? `Esta es una oración bastante larga número ${i + 1} que supera claramente el límite de una sola línea sin ningún corte.`
            : `Frase corta ${i + 1}.`,
      })),
    );
    const rawRd = assessSubtitleLineBreakReadiness(unbrokenSheet, esSpec);
    expect(rawRd.isLikelyUnbroken).toBe(true);
    expect(rawRd.atRowCount).toBe(0);
    expect(rawRd.overSingleNoAtCount).toBe(8);

    // Line-broken sheet with '@' marks -> must pass readiness check!
    const brokenSheet = makeSyntheticSheet(
      Array.from({ length: 12 }, (_, i) => ({
        line: String(i + 1),
        role: "Host",
        target:
          i < 8
            ? `Esta es una oración número ${i + 1}@dividida correctamente en dos líneas.`
            : `Frase corta ${i + 1}.`,
      })),
    );
    const okRd = assessSubtitleLineBreakReadiness(brokenSheet, esSpec);
    expect(okRd.isLikelyUnbroken).toBe(false);
    expect(okRd.atRowCount).toBe(8);

    // Short-lines-only script with 0 '@' -> must NOT false-positive as unbroken!
    const allShortSheet = makeSyntheticSheet(
      Array.from({ length: 12 }, (_, i) => ({
        line: String(i + 1),
        role: "Host",
        target: `Hola, frase breve ${i + 1}.`,
      })),
    );
    const shortRd = assessSubtitleLineBreakReadiness(allShortSheet, esSpec);
    expect(shortRd.isLikelyUnbroken).toBe(false);
  });
});
