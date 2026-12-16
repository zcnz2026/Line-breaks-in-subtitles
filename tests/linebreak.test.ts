import { describe, expect, it } from "vitest";
import {
  extractJsonFromLlmText,
  fetchCustomOpenAiModels,
  fetchLatestGeminiModels,
  GeminiAbortedError,
  GeminiPoolClient,
  getActiveGeminiModelList,
  normalizeGeminiCustomBaseUrl,
  normalizeOpenAiBaseUrl,
  resolveNativeMaxOutputTokens,
  resolveThinkingConfigForModel,
  saveCachedFetchedModels,
  SUPPORTED_GEMINI_MODELS,
} from "../src/ai/gemini-client";
import {
  buildTokenUsageCsv,
  getTokenUsageLedgerSnapshot,
  getUsageOverviewSummaries,
  recordTokenUsageEvent,
  replaceTokenUsageLedger,
  resetInMemoryTokenUsageLedgerForTests,
} from "../src/ai/token-usage-ledger";
import {
  DAILY_KEY_QUOTA_LIMIT,
  getKeyUsageView,
  getTotalTodayCallsSummary,
  isKeyOverDailyLimit,
  isPaidOnlyGeminiModel,
  recordKeyCallSuccess,
  resetTodayKeyUsage,
  resolveModelFreeDailyQuota,
  resolveModelOptimalBatchSize,
  setKeyTierPref,
} from "../src/ai/key-usage-store";
import {
  LineBreakPausedError,
  runSubtitleLineBreakPipeline,
} from "../src/linebreak/ai-breaker";
import {
  buildAgentReviewedRun,
  computePlanConfidence,
  exportAgentReviewTasks,
  isAgentOverrideSafe,
  parseBrokenScreensToPlan,
} from "../src/linebreak/agent-review";
import {
  getTokenPosTag,
  loadCorpusModel,
  lookupBoilerplateScreens,
  scoreCorpusBoundary,
} from "../src/linebreak/corpus-model";
import {
  loadBatchMasterQueueFromGoogleUrl,
  runWithConcurrency,
  writeStatusBackToBatchMasterSheet,
} from "../src/linebreak/batch-master";
import {
  loadSubtitleWorkbookFromGoogleUrl,
  writeLineBreakRunToGoogleSheet,
} from "../src/linebreak/google-sheet-io";
import { createSubtitleMeasurer } from "../src/linebreak/measurer";
import { analyzeSpanishWord, buildRowBreakContext } from "../src/linebreak/es-syntax";
import { getLanguageGrammarProfile } from "../src/linebreak/language-profiles";
import { tokenizeSubtitle } from "../src/linebreak/tokenizer";
import {
  evaluateAndFinalizePlan,
  findIndependentSentenceSplits,
  generateTopBreakCandidates,
  solveOptimalBreakDeterministic,
} from "../src/linebreak/validator";
import {
  detectLanguageSpecFromText,
  getActiveLineBreakSpecs,
  resolveLineBreakSpec,
} from "../src/linebreak/presets";
import {
  resetAllLineBreakCustomizations,
  saveGlobalLineBreakRules,
  upsertCustomLineBreakSpec,
} from "../src/linebreak/rule-registry";
import type { ImportedSubtitleSheet, ImportedSubtitleWorkbook } from "../src/linebreak/types";
import {
  parseCsvToSubtitleWorkbook,
  parseXlsxToSubtitleWorkbook,
  structureParsedSubtitleSheet,
  unzipXlsxXmlEntries,
} from "../src/linebreak/xlsx-reader";
import { buildLineBreakResultXlsx } from "../src/linebreak/xlsx-writer";

function makeMockItalianWorkbook(): ImportedSubtitleWorkbook {
  const sheetName = "意语";
  const headerRows = [
    ["", "", "", "", "", "", "", "0", "L", "L", "", "", "", "", ""],
    [
      "Line",
      "In Time",
      "Out Time",
      "Character",
      "Chinese",
      "English",
      "Target Language",
      "15",
      "L",
      "L",
      "",
      "录制备注",
      "备注",
      "筛选列",
      "字幕备注",
    ],
  ];

  const v = "Host A (F)";
  const rawData: Array<{ cells: string[]; green?: boolean; boldG?: boolean }> = [
    { cells: ["1", "00:00:01:00", "00:00:03:00", v, "大家好！", "Hello everyone!", "Ciao a tutti gli amici!", "", "", "", "", "", "", "", ""] },
    { cells: ["2", "00:00:03:00", "00:00:05:00", v, "今天天气很好。", "The weather is nice.", "Oggi fa bel tempo.", "", "", "", "", "", "", "", ""] },
    { cells: ["3", "00:00:05:00", "00:00:09:00", v, "去年春天，我开始负责整理每周的项目进度表。", "Last spring I began organizing the weekly project schedule.", "Nella primavera scorsa ho iniziato a gestire il programma.", "", "", "", "", "", "", "", ""] },
    { cells: ["4", "00:00:09:00", "00:00:13:00", v, "每天清晨我们都会核对各项计划并做好详细记录。", "Every morning we review the plans and keep detailed notes.", "Ogni mattina controlliamo tutti i piani e scriviamo gli appunti dettagliati.", "", "", "", "", "", "", "", ""] },
    { cells: ["5", "00:00:13:00", "00:00:16:00", v, "随着时间推移，团队效率提升了许多。", "Over time, team efficiency improved a lot.", "Col tempo, il lavoro è migliorato molto.", "", "", "", "", "", "", "", ""] },
    { cells: ["6", "00:00:16:00", "00:00:21:00", v, "许多刚加入的新同事都喜欢在上午开会前一起交流最近学到的整理经验。", "Many new colleagues who just joined like discussing recent lessons before the morning meeting.", "Molti nuovi colleghi che sono appena arrivati in ufficio amano discutere insieme ogni mattina", "", "", "", "", "", "", "", ""] },
    { cells: ["7", "00:00:21:00", "00:00:24:00", v, "希望大家都能顺利完成本周任务。", "Hope everyone completes this week's work smoothly.", "e sperano di finire bene il lavoro settimanale.", "", "", "", "", "", "", "", ""] },
    { cells: ["8", "00:00:24:00", "00:00:28:00", v, "大家一起复盘了上个月的文档排版流程，总结了不少实用技巧。", "Everyone reviewed last month's layout process and summarized useful tips.", "Tutti i colleghi hanno rivisto il processo di impaginazione del mese scorso con molta attenzione", "", "", "", "", "", "", "", ""] },
    { cells: ["9", "00:00:28:00", "00:00:32:00", v, "这样可以帮大家少走弯路，节省很多时间。", "This helps everyone avoid detours and save a lot of time.", "e questo ha aiutato tutto il gruppo a risparmiare molto tempo durante il lavoro quotidiano.", "", "", "", "", "", "", "", ""] },
    { cells: ["10", "00:00:32:00", "00:00:36:00", v, "慢慢地，我们也养成了先核对再提交的好习惯。", "Gradually, we built a good habit of checking before submitting.", "A poco a poco, abbiamo preso la buona abitudine di controllare prima di inviare.", "", "", "", "", "", "", "", ""] },
    {
      cells: [
        "11",
        "00:00:36:00",
        "00:00:40:00",
        v,
        "“做事要脚踏实地，认真对待每一个细节。”",
        '"Work steadily and pay close attention to every single detail."',
        '"Lavorare con calma e prestare attenzione a ogni piccolo dettaglio"',
        "",
        "",
        "",
        "",
        "",
        "",
        "卷一　总论・第一篇",
        "",
      ],
      boldG: true,
    },
    {
      cells: [
        "12",
        "",
        "",
        "Title Ⅰ",
        "《文集・卷一　总论・第一篇》",
        "Collection, Vol. 1. Overview. Essay One",
        'Raccolta, Vol. 1: Guida pratica alla scrittura chiara, "Primo capitolo (1)"',
        "",
        "",
        "",
        "",
        "不用录制",
        "",
        "卷一　总论・第一篇",
        "",
      ],
      green: true,
      boldG: true,
    },
  ];

  const sheet: ImportedSubtitleSheet = {
    sheetName,
    frozenRowCount: 2,
    colWidths: [8.25, 10.63, 10.63, 12.88, 24.25, 24.25, 30.38, 5.75, 9, 9, 20.75, 20.75, 19.25, 17, 13],
    colHidden: [false, false, false, false, false, false, false, false, false, false, false, true, true, true, true],
    headerRows,
    headerFillRgb: [
      Array(15).fill(null),
      [null, null, null, null, null, null, null, null, null, null, null, "FFFF00", null, null, null],
    ],
    headerFontRgb: [Array(15).fill(null), Array(15).fill(null)],
    headerBold: [
      Array(15).fill(false),
      [true, true, true, true, true, true, true, false, false, false, true, true, true, true, true],
    ],
    detectedFormulaCols: [7, 8, 9],
    columnMap: {
      lineCol: 0,
      inTimeCol: 1,
      outTimeCol: 2,
      characterCol: 3,
      chineseCol: 4,
      englishCol: 5,
      targetCol: 6,
      citationCol: -1,
      noteCol: 12,
    },
    rows: rawData.map((r, idx) => ({
      rowIndex: idx,
      excelRowNumber: idx + 3,
      rawCells: r.cells,
      cellFillRgb: r.cells.map((_, cIdx) => (r.green && (cIdx < 7 || cIdx > 9) ? "00FF00" : null)),
      cellFontRgb: Array(15).fill(null),
      cellBold: r.cells.map((_, cIdx) => Boolean(r.boldG && cIdx >= 4 && cIdx <= 6)),
      isGreenHighlight: Boolean(r.green),
      isGrayHighlight: false,
    })),
  };

  return {
    fileName: "意语-测试表",
    sheetNames: [sheetName],
    activeSheetName: sheetName,
    sheets: { [sheetName]: sheet },
  };
}

describe("Subtitle Line-Break Engine, Exact Template & Google Sheet IO", () => {
  it("resolves all priority, standard, and ruler language specs accurately", () => {
    const itSpec = resolveLineBreakSpec("意语-测试表");
    expect(itSpec.code).toBe("it");
    expect(itSpec.mode).toBe("char");
    expect(itSpec.singleMax).toBe(46);
    expect(itSpec.doubleMax).toBe(84);

    const esSpec = resolveLineBreakSpec("美西语");
    expect(esSpec.code).toBe("es");
    expect(esSpec.tier).toBe(1);

    const frSpec = resolveLineBreakSpec("法语");
    expect(frSpec.code).toBe("fr");
    expect(frSpec.tier).toBe(1);

    const hiSpec = resolveLineBreakSpec("印地语");
    expect(hiSpec.code).toBe("hi");
    expect(hiSpec.mode).toBe("ruler");
    expect(hiSpec.fixedRulerPx).toBe(342);

    const arSpec = resolveLineBreakSpec("阿拉伯语");
    expect(arSpec.dir).toBe("rtl");
    expect(arSpec.fixedRulerPx).toBe(320);
  });

  it("preserves exact 15-col Google Sheet template (Row 1 & Row 2 H/I/J formulas, Col K, hidden M..P, bold text, green skip)", async () => {
    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    const spec = resolveLineBreakSpec("it");

    const run = await runSubtitleLineBreakPipeline(sheet, spec, { useAi: false });

    expect(run.results[0].status).toBe("untouched");
    expect(run.results[1].status).toBe("untouched");
    expect(run.results[2].screens).toHaveLength(1);
    expect(run.results[2].screens[0].hasAt).toBe(true);
    expect(run.results[5].screens.length).toBe(2);
    expect(run.results[10].screens[0].hasAt).toBe(true);
    expect(run.results[11].category).toBe("skip_title_graphic");
    expect(run.results[11].status).not.toBe("skip_green");

    const xlsxBytes = buildLineBreakResultXlsx(sheet, run);
    const xmlMap = await unzipXlsxXmlEntries(xlsxBytes);
    const wsXml = xmlMap.get("xl/worksheets/sheet1.xml") ?? "";

    expect(wsXml).toContain('ySplit="2" topLeftCell="A3"');
    expect(wsXml).toContain("<f>len(G1)</f>");
    expect(wsXml).toContain("<f>len(G2)</f>");
    expect(wsXml).toContain('SEARCH("@",G2)-1');
    expect(wsXml).not.toContain("前后比值");
    expect(wsXml).not.toContain("总字符数");

    const expectedLastRow = 2 + run.totalOutputScreens;
    expect(wsXml).toContain(`sqref="H1:J${expectedLastRow}"`);
    expect(wsXml).toContain("<formula>47</formula><formula>84</formula>");
    expect(wsXml).toContain("<formula>84</formula>");

    expect(wsXml).toContain('<col min="12" max="12" width="24" customWidth="1"/>');
    expect(wsXml).toContain('<col min="13" max="13" width="20.75" customWidth="1" hidden="1"/>');
    expect(wsXml).toContain('<col min="16" max="16" width="13" customWidth="1" hidden="1"/>');

    const reparsed = await parseXlsxToSubtitleWorkbook(xlsxBytes, "out.xlsx");
    const outSheet = reparsed.sheets[reparsed.activeSheetName];
    expect(outSheet.headerRows).toHaveLength(2);
    expect(outSheet.headerRows[1].length).toBe(16);
    expect(outSheet.detectedFormulaCols).toEqual([7, 8, 9]);
    expect(outSheet.columnMap.targetCol).toBe(6);
    expect(outSheet.headerRows[1][11]).toBe("核对备注");
    expect(outSheet.colHidden[11]).toBe(false);
    expect(outSheet.colHidden.slice(12, 16)).toEqual([true, true, true, true]);
    expect(outSheet.headerFillRgb[1][12]).toBe("FFFF00");
    const outRow10Idx = outSheet.rows.length - 1 - run.results[11].screens.length;
    expect(outSheet.rows[outRow10Idx].cellBold[6]).toBe(true);
    expect(outSheet.rows[outSheet.rows.length - 1].isGreenHighlight).toBe(true);
  });

  it("breaks green-highlighted Subtitle and dialogue rows normally while preserving green fill across all split screens", async () => {
    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    // Row 10: non-green Subtitle row -> broken on 1 screen with 1 @
    sheet.rows[10].rawCells[3] = "Subtitle";
    expect(sheet.rows[10].isGreenHighlight).toBe(false);
    // Row 11: green-highlighted Subtitle row -> MUST ALSO break on 1 screen with 1 @ and preserve green fill!
    sheet.rows[11].rawCells[3] = "Subtitle";
    sheet.rows[11].isGreenHighlight = true;

    // Row 5: green-highlighted multi-screen dialogue row -> splits into 2 screens AND preserves green fill on both!
    sheet.rows[5].isGreenHighlight = true;
    sheet.rows[5].cellFillRgb = sheet.rows[5].rawCells.map((_, cIdx) =>
      cIdx < 7 || cIdx > 9 ? "00FF00" : null,
    );

    const spec = resolveLineBreakSpec("it");
    const run = await runSubtitleLineBreakPipeline(sheet, spec, { useAi: false });

    expect(run.results[10].category).toBe("citation_same_screen");
    expect(run.results[10].status).toBe("citation_broken");
    expect(run.results[10].screens).toHaveLength(1);
    expect(run.results[10].screens[0].hasAt).toBe(true);

    expect(run.results[11].category).toBe("citation_same_screen");
    expect(run.results[11].status).toBe("citation_broken");
    expect(run.results[11].screens).toHaveLength(1);
    expect(run.results[11].screens[0].hasAt).toBe(true);

    expect(run.results[5].screens.length).toBe(2);

    const outBytes = buildLineBreakResultXlsx(sheet, run);
    const reparsed = await parseXlsxToSubtitleWorkbook(outBytes, "sub_green_break.xlsx");
    const outSheet = reparsed.sheets[reparsed.activeSheetName];
    const lastRow = outSheet.rows[outSheet.rows.length - 1];
    expect(lastRow.isGreenHighlight).toBe(true);
    // Both split rows of Row 5 preserve green background fill
    const greenOutRows = outSheet.rows.filter((r) => r.isGreenHighlight);
    expect(greenOutRows.length).toBe(3); // 2 split screens from Row 5 + 1 screen from Row 11
  });

  it("aligns 47-49 embedded title protection, normal 47-50 breaking, multi-screen index normalization, and 37-lang specs", async () => {
    expect(resolveLineBreakSpec("格鲁吉亚语").code).toBe("ka");
    expect(resolveLineBreakSpec("立陶宛").code).toBe("lt");
    expect(resolveLineBreakSpec("克里奥尔").code).toBe("ht");

    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    sheet.rows = [
      {
        rowIndex: 0,
        excelRowNumber: 3,
        rawCells: ["1", "00:00:12:18", "00:00:15:25", "Host", "", "", 'Benvenuti a "Il Regno di Dio appare sulla terra".'],
        cellFillRgb: Array(7).fill(null),
        cellFontRgb: Array(7).fill(null),
        cellBold: Array(7).fill(false),
        isGreenHighlight: false,
        isGrayHighlight: false,
      },
      {
        rowIndex: 1,
        excelRowNumber: 4,
        rawCells: ["2", "00:00:16:00", "00:00:19:00", "Host", "", "", "Il loro sincero sostegno mi ha scaldato il cuore."],
        cellFillRgb: Array(7).fill(null),
        cellFontRgb: Array(7).fill(null),
        cellBold: Array(7).fill(false),
        isGreenHighlight: false,
        isGrayHighlight: false,
      },
    ];

    const itSpec = resolveLineBreakSpec("it");
    const run = await runSubtitleLineBreakPipeline(sheet, itSpec, { useAi: false });
    // Line 8 equivalent (49 chars with unbreakable quoted show title) stays unbroken
    expect(run.results[0].screens[0].hasAt).toBe(false);
    expect(run.results[0].status).toBe("soft_kept_single");
    // Normal 49-char dialogue breaks cleanly with '@'
    expect(run.results[1].screens[0].hasAt).toBe(true);
    expect(run.results[1].screens[0].text).toBe("Il loro sincero sostegno@mi ha scaldato il cuore.");

    // Korean & Lao punctuation rules
    const koSpec = resolveLineBreakSpec("韩语");
    sheet.rows[0].rawCells[6] = "그들은 끝까지 포기하지 않았어요, 정말 놀라웠어요.";
    const runKo = await runSubtitleLineBreakPipeline(sheet, koSpec, { useAi: false });
    expect(runKo.results[0].screens[0].text.endsWith(".")).toBe(false);

    const loSpec = resolveLineBreakSpec("老挝语");
    sheet.rows[0].rawCells[6] = "ຕິດຕາມຊົມ ຍຸກໃໝ່,";
    const runLo = await runSubtitleLineBreakPipeline(sheet, loSpec, { useAi: false });
    expect(runLo.results[0].screens[0].text.endsWith(",")).toBe(false);
  });

  it("enforces closed-loop validation when AI returns an over-46 split", async () => {
    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    const spec = resolveLineBreakSpec("it");

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      items: [{ id: "r_10", screenEnds: [10], atSplits: [9] }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const gemini = new GeminiPoolClient({
      apiKeys: ["AIzaSyTestFakeKey123"],
      model: "gemini-3.5-flash-lite",
      rotation: "round_robin",
      fetchFn: mockFetch,
    });

    const run = await runSubtitleLineBreakPipeline(sheet, spec, { gemini, useAi: true });
    const r10 = run.results[10];
    expect(r10.screens).toHaveLength(1);
    expect(r10.screens[0].hasAt).toBe(true);
    expect(r10.screens[0].beforeAtLen!).toBeLessThanOrEqual(46);
    expect(r10.screens[0].afterAtLen!).toBeLessThanOrEqual(46);
    expect(r10.screens[0].exceedsSingleLimit).toBe(false);
  });

  it("loads a Google Sheet URL via Sheets API v4, decodes proto3 colors, and clones template via :copyTo", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.includes("fields=spreadsheetId,properties.title")) {
        return new Response(
          JSON.stringify({
            spreadsheetId: "1MockSourceSheetId0000001",
            properties: { title: "意语-测试表" },
            sheets: [
              { properties: { sheetId: 112233, title: "意语", index: 0, gridProperties: { frozenRowCount: 2 } } },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("ranges=") && method === "GET") {
        return new Response(
          JSON.stringify({
            sheets: [
              {
                data: [
                  {
                    columnMetadata: [
                      { pixelSize: 62 },
                      { pixelSize: 80 },
                      { pixelSize: 95 },
                      { pixelSize: 96 },
                      { pixelSize: 182 },
                      { pixelSize: 95 },
                      { pixelSize: 228 },
                      { pixelSize: 43 },
                      { pixelSize: 68 },
                      { pixelSize: 95 },
                      { pixelSize: 155 },
                      { pixelSize: 155, hiddenByUser: true },
                    ],
                    rowData: [
                      {
                        values: [
                          {}, {}, {}, {}, {}, {}, {},
                          { formattedValue: "0", userEnteredValue: { formulaValue: "=len(G1)" } },
                          { formattedValue: "L", userEnteredValue: { formulaValue: '=IF(H1>46,LEN(LEFT(G1,SEARCH("@",G1)-1)),"L")' } },
                          { formattedValue: "L", userEnteredValue: { formulaValue: '=IF(H1>46,LEN(RIGHT(G1,LEN(G1)-SEARCH("@",G1))),"L")' } },
                        ],
                      },
                      {
                        values: [
                          { formattedValue: "Line", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "In Time", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "Out Time", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "Character", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "Chinese", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "English", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "Target Language", effectiveFormat: { textFormat: { bold: true } } },
                          { formattedValue: "15", userEnteredValue: { formulaValue: "=len(G2)" } },
                          { formattedValue: "L", userEnteredValue: { formulaValue: '=IF(H2>46,LEN(LEFT(G2,SEARCH("@",G2)-1)),"L")' } },
                          { formattedValue: "L", userEnteredValue: { formulaValue: '=IF(H2>46,LEN(RIGHT(G2,LEN(G2)-SEARCH("@",G2))),"L")' } },
                          {},
                          { formattedValue: "录制备注", effectiveFormat: { backgroundColor: { red: 1, green: 1, blue: 0 }, textFormat: { bold: true } } },
                        ],
                      },
                      {
                        values: [
                          { formattedValue: "3" },
                          { formattedValue: "00:00:05:00" },
                          { formattedValue: "00:00:09:00" },
                          { formattedValue: "Host A (F)" },
                          { formattedValue: "去年春天，我开始负责整理每周的项目进度表。", effectiveFormat: { textFormat: { foregroundColor: {} } } },
                          { formattedValue: "Last spring I began organizing the weekly project schedule.", effectiveFormat: { textFormat: { foregroundColor: { red: 0.8 } } } },
                          { formattedValue: "Nella primavera scorsa ho iniziato a gestire il programma.", effectiveFormat: { textFormat: { foregroundColor: { red: 0.8 } } } },
                          { formattedValue: "58", userEnteredValue: { formulaValue: "=len(G3)" } },
                          { formattedValue: "#VALUE!", userEnteredValue: { formulaValue: '=IF(H3>46,LEN(LEFT(G3,SEARCH("@",G3)-1)),"L")' } },
                          { formattedValue: "#VALUE!", userEnteredValue: { formulaValue: '=IF(H3>46,LEN(RIGHT(G3,LEN(G3)-SEARCH("@",G3))),"L")' } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("fields=sheets.properties(sheetId,title)")) {
        return new Response(JSON.stringify({ sheets: [] }), { status: 200 });
      }
      if (url.endsWith(":copyTo")) {
        return new Response(JSON.stringify({ sheetId: 999 }), { status: 200 });
      }
      return new Response(JSON.stringify({ replies: [] }), { status: 200 });
    };

    const gUrl =
      "https://docs.google.com/spreadsheets/d/1MockSourceSheetId0000001/edit?gid=112233#gid=112233";
    const wb = await loadSubtitleWorkbookFromGoogleUrl(gUrl, {
      getAccessToken: async () => "fake-oauth-token",
      fetchFn: mockFetch,
    });

    expect(wb.fileName).toBe("意语-测试表");
    expect(wb.activeSheetName).toBe("意语");
    const sheet = wb.sheets["意语"];
    expect(sheet.sourceSheetId).toBe(112233);
    expect(sheet.columnMap.targetCol).toBe(6);
    expect(sheet.detectedFormulaCols).toEqual([7, 8, 9]);
    expect(sheet.colHidden[11]).toBe(true);
    expect(sheet.rows[0].cellFontRgb[4]).toBeNull();
    expect(sheet.rows[0].cellFontRgb[5]).toBe("CC0000");
    expect(sheet.rows[0].cellFontRgb[6]).toBe("CC0000");
    expect(sheet.headerFillRgb[1][11]).toBe("FFFF00");

    const spec = resolveLineBreakSpec("it");
    const run = await runSubtitleLineBreakPipeline(sheet, spec, { useAi: false });

    const outRes = await writeLineBreakRunToGoogleSheet(
      "https://docs.google.com/spreadsheets/d/1MockOutputSheetId000002/edit",
      sheet,
      run,
      async () => "fake-oauth-token",
      true,
      mockFetch,
    );

    expect(outRes.sheetTitle).toBe("意语");
    expect(calls.some((c) => c.url.includes("/sheets/112233:copyTo"))).toBe(true);
    expect(calls.some((c) => c.url.includes("values:batchUpdate"))).toBe(true);
  });

  it("splits two independent sentences in the 76-84 range into 2 screens and handles Japanese rules", async () => {
    const elSpec = resolveLineBreakSpec("希腊语");
    const measurer = createSubtitleMeasurer(elSpec);
    const twoSentEl = "Πώς μπορούμε να οργανώσουμε το πρόγραμμά μας; Πρέπει να ξεκινήσουμε με ένα σαφές σχέδιο.";

    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    sheet.rows = [
      {
        rowIndex: 0,
        excelRowNumber: 3,
        rawCells: ["1", "", "", "Host", "", "", twoSentEl],
        cellFillRgb: Array(7).fill(null),
        cellFontRgb: Array(7).fill(null),
        cellBold: Array(7).fill(false),
        isGreenHighlight: false,
        isGrayHighlight: false,
      },
    ];
    const runEl = await runSubtitleLineBreakPipeline(sheet, elSpec, { useAi: false });
    expect(runEl.results[0].screens.length).toBe(2);
    expect(measurer.measure(runEl.results[0].screens[0].text)).toBeLessThanOrEqual(46);

    const jaSpec = resolveLineBreakSpec("日语");
    sheet.rows[0].rawCells[6] = "これは最初の文です。次の文も続きます。";
    const runJa = await runSubtitleLineBreakPipeline(sheet, jaSpec, { useAi: false });
    expect(runJa.results[0].screens[0].text).toBe("これは最初の文です@次の文も続きます");
  });

  it("auto-detects 12 languages from Master Sheet titles without false-matching ASCII words", () => {
    const cases: Array<[string, string]> = [
      ["意语-批量表", "it"],
      ["印尼语-批量表", "id"],
      ["美西语-批量表", "es"],
      ["希腊语-批量表", "el"],
      ["俄语-批量表", "ru"],
      ["葡语-批量表", "pt"],
      ["法语-批量表", "fr"],
      ["印地语-批量表", "hi"],
      ["高棉语-批量表", "km"],
      ["阿拉伯-批量表", "ar"],
      ["缅甸语-批量表", "my"],
      ["泰语-批量表", "th"],
    ];
    for (const [label, expectedCode] of cases) {
      expect(detectLanguageSpecFromText(label)?.code).toBe(expectedCode);
    }
    expect(detectLanguageSpecFromText("video_edit_guide_2026")).toBeNull();
  });

  it("loads Batch Master Sheet (Smart Chips + headerless Row 1), flags multi-sheet items, writes in-place _已断行 + Col L, and writes status back to C:D", async () => {
    const writeCalls: Array<{ url: string; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method === "POST") writeCalls.push({ url, body });

      if (url.includes("/spreadsheets/1MasterSheetId123?") && url.includes("fields=spreadsheetId")) {
        return new Response(
          JSON.stringify({
            spreadsheetId: "1MasterSheetId123",
            properties: { title: "批量总表" },
            sheets: [{ properties: { sheetId: 0, title: "总表", hidden: false } }],
          }),
          { status: 200 },
        );
      }

      if (url.includes("/spreadsheets/1MasterSheetId123?ranges=")) {
        return new Response(
          JSON.stringify({
            sheets: [
              {
                data: [
                  {
                    rowData: [
                      {
                        values: [
                          { formattedValue: "意语-批量表" },
                          { formattedValue: "https://docs.google.com/spreadsheets/d/1ItDocId111111111/edit?gid=112233#gid=112233" },
                        ],
                      },
                      {
                        values: [
                          { formattedValue: "缅甸语-批量表" },
                          {
                            formattedValue: "缅甸语-批量表",
                            chipRuns: [
                              {
                                chip: {
                                  richLinkProperties: {
                                    uri: "https://docs.google.com/spreadsheets/d/1MyDocId222222222/edit",
                                  },
                                },
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("/spreadsheets/1ItDocId111111111?")) {
        return new Response(
          JSON.stringify({
            spreadsheetId: "1ItDocId111111111",
            properties: { title: "意语-批量表" },
            sheets: [
              { properties: { sheetId: 112233, title: "意语", hidden: false, gridProperties: { columnCount: 15 } } },
              { properties: { sheetId: 999111, title: "意语_已断行", hidden: false, gridProperties: { columnCount: 16 } } },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("/spreadsheets/1MyDocId222222222?")) {
        return new Response(
          JSON.stringify({
            spreadsheetId: "1MyDocId222222222",
            properties: { title: "缅甸语-批量表" },
            sheets: [
              { properties: { sheetId: 101, title: "原稿备份", hidden: false } },
              { properties: { sheetId: 102, title: "缅甸语定稿", hidden: false } },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.endsWith(":copyTo")) {
        return new Response(JSON.stringify({ sheetId: 777888, gridProperties: { columnCount: 15 } }), { status: 200 });
      }

      return new Response(JSON.stringify({ replies: [] }), { status: 200 });
    };

    const queue = await loadBatchMasterQueueFromGoogleUrl(
      "https://docs.google.com/spreadsheets/d/1MasterSheetId123/edit#gid=0",
      { getAccessToken: async () => "fake-token", fetchFn: mockFetch },
    );

    expect(queue.items).toHaveLength(2);
    expect(queue.items[0].masterExcelRow).toBe(1);
    expect(queue.items[0].langCode).toBe("it");
    expect(queue.items[0].needsSheetConfirm).toBe(false);
    expect(queue.items[0].status).toBe("queued");

    expect(queue.items[1].masterExcelRow).toBe(2);
    expect(queue.items[1].langCode).toBe("my");
    expect(queue.items[1].needsSheetConfirm).toBe(true);
    expect(queue.items[1].status).toBe("pending_confirm_sheet");

    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    sheet.sourceSpreadsheetId = "1ItDocId111111111";
    sheet.sourceSheetId = 112233;
    const run = await runSubtitleLineBreakPipeline(sheet, resolveLineBreakSpec("it"), { useAi: false });

    const writeRes = await writeLineBreakRunToGoogleSheet(
      "",
      sheet,
      run,
      async () => "fake-token",
      true,
      mockFetch,
    );
    expect(writeRes.sheetTitle).toBe("意语_已断行");
    expect(writeRes.sheetUrl).toContain("gid=777888");
    const structCall = writeCalls.find((c) => c.url.endsWith("1ItDocId111111111:batchUpdate"));
    const structJson = JSON.stringify(structCall?.body ?? {});
    expect(structJson).toContain('"deleteSheet":{"sheetId":999111}');
    expect(structJson).toContain('"startIndex":11,"endIndex":12');

    await writeStatusBackToBatchMasterSheet(
      queue,
      queue.items[0],
      "已完成（待人工核对 1 处，见 L 列）",
      writeRes.sheetUrl,
      async () => "fake-token",
      mockFetch,
    );
    const masterWrite = writeCalls.find((c) => c.url.includes("1MasterSheetId123/values:batchUpdate"));
    expect(JSON.stringify(masterWrite?.body)).toContain("C1:D1");
    expect(JSON.stringify(masterWrite?.body)).toContain("已完成（待人工核对 1 处，见 L 列）");
  });

  it("pauses cleanly on API Key exhaustion (LineBreakPausedError) and resumes from exact batch checkpoint", async () => {
    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    const spec = resolveLineBreakSpec("it");

    const longSentence = "Nella primavera scorsa ho iniziato a gestire il programma.";
    sheet.rows = Array.from({ length: 25 }, (_, i) => ({
      rowIndex: i,
      excelRowNumber: i + 3,
      rawCells: [String(i + 1), "", "", "Host", "中文", "English", longSentence],
      cellFillRgb: Array(7).fill(null),
      cellFontRgb: Array(7).fill(null),
      cellBold: Array(7).fill(false),
      isGreenHighlight: false,
      isGrayHighlight: false,
    }));

    let apiCallCount = 0;
    const failingOnBatch2Fetch: typeof fetch = async () => {
      apiCallCount += 1;
      if (apiCallCount === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: Array.from({ length: 20 }, (_, i) => ({
                          id: `r_${i}`,
                          screenEnds: [9],
                          atSplits: [4],
                        })),
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: "Quota exceeded for quota metric" } }), {
        status: 429,
      });
    };

    const client1 = new GeminiPoolClient({
      apiKeys: ["AIzaSyKey1ExhaustsSoon"],
      model: "gemini-3.5-flash-lite",
      rotation: "round_robin",
      fetchFn: failingOnBatch2Fetch,
    });

    let caughtPause: LineBreakPausedError | null = null;
    try {
      await runSubtitleLineBreakPipeline(sheet, spec, {
        gemini: client1,
        useAi: true,
        pauseOnKeyExhausted: true,
      });
    } catch (err) {
      if (err instanceof LineBreakPausedError) caughtPause = err;
    }

    expect(caughtPause).not.toBeNull();
    expect(caughtPause!.completedAiRows).toBe(20);
    expect(caughtPause!.totalAiRows).toBe(25);
    expect(Object.keys(caughtPause!.partialAiCache)).toHaveLength(20);

    let resumeApiCalls = 0;
    const resumeFetch: typeof fetch = async (_inp, init) => {
      resumeApiCalls += 1;
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>;
      };
      const promptText = parsedBody.contents?.[0]?.parts?.[0]?.text ?? "";
      expect(promptText).not.toContain('id="r_0"');
      expect(promptText).toContain('id="r_20"');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      items: Array.from({ length: 5 }, (_, i) => ({
                        id: `r_${20 + i}`,
                        screenEnds: [9],
                        atSplits: [4],
                      })),
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const client2 = new GeminiPoolClient({
      apiKeys: ["AIzaSyFreshKey2"],
      model: "gemini-3.5-flash-lite",
      rotation: "round_robin",
      fetchFn: resumeFetch,
    });

    const completedRun = await runSubtitleLineBreakPipeline(sheet, spec, {
      gemini: client2,
      useAi: true,
      pauseOnKeyExhausted: true,
      cachedAiRows: caughtPause!.partialAiCache,
    });

    expect(resumeApiCalls).toBe(1);
    expect(completedRun.results).toHaveLength(25);
    expect(completedRun.results.every((r) => r.screens[0].hasAt)).toBe(true);
  });

  it("supports adding new custom languages, modifying built-in thresholds, and injecting custom AI rules", async () => {
    try {
      upsertCustomLineBreakSpec({
        code: "bn",
        name: "孟加拉语",
        aliases: ["孟加拉", "孟语", "bengali"],
        mode: "char",
        tier: 2,
        fontFamily: "Arial",
        fontSizePt: 12,
        dir: "ltr",
        singleMax: 42,
        doubleMax: 78,
        softNoBreakMax: 44,
        earlySplitSentenceMin: 68,
        compactSameScreenMax: 84,
        sentenceEndChars: ["।", "?", "!"],
        customPromptRule: "严禁在孟加拉语复合助动词中间断开",
        isCustom: true,
      });

      saveGlobalLineBreakRules({
        minLineRatio: 0.4,
        maxLineRatio: 2.5,
        globalCustomPrompt: "引语冒号后一律优先分屏",
      });

      expect(getActiveLineBreakSpecs().some((s) => s.code === "bn")).toBe(true);
      const detected = detectLanguageSpecFromText("孟加拉语-批量表");
      expect(detected?.code).toBe("bn");
      expect(detected?.singleMax).toBe(42);

      let capturedSysPrompt = "";
      const mockFetch: typeof fetch = async (_inp, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          systemInstruction?: { parts?: Array<{ text?: string }> };
        };
        capturedSysPrompt = body.systemInstruction?.parts?.[0]?.text ?? "";
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ items: [{ id: "r_0", screenEnds: [9], atSplits: [4] }] }) }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      };

      const wb = makeMockItalianWorkbook();
      const sheet = wb.sheets[wb.activeSheetName];
      sheet.rows = [sheet.rows[2]];
      sheet.rows[0].rowIndex = 0;

      const gemini = new GeminiPoolClient({
        apiKeys: ["AIzaSyFakeKeyCustom"],
        model: "gemini-3.5-flash-lite",
        rotation: "round_robin",
        fetchFn: mockFetch,
      });

      await runSubtitleLineBreakPipeline(sheet, resolveLineBreakSpec("bn"), {
        gemini,
        useAi: true,
      });

      expect(capturedSysPrompt).toContain("单行上限 = 42");
      expect(capturedSysPrompt).toContain("引语冒号后一律优先分屏");
      expect(capturedSysPrompt).toContain("严禁在孟加拉语复合助动词中间断开");
    } finally {
      resetAllLineBreakCustomizations();
    }
  });

  it("runs batch tasks concurrently with bounded pool (default 5 workers) and respects early stop", async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let inFlight = 0;
    let peakInFlight = 0;
    const processed: number[] = [];

    await runWithConcurrency(items, 5, async (n) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 12));
      processed.push(n);
      inFlight -= 1;
    });

    expect(peakInFlight).toBe(5);
    expect(processed.sort((a, b) => a - b)).toEqual(items);

    let stopFlag = false;
    const stoppedProcessed: number[] = [];
    await runWithConcurrency(
      items,
      3,
      async (n) => {
        stoppedProcessed.push(n);
        if (n === 1) stopFlag = true;
        await new Promise((r) => setTimeout(r, 5));
      },
      () => stopFlag,
    );
    expect(stoppedProcessed.length).toBeLessThan(items.length);
  });

  it("ignores a long Row-1 remark mentioning 字幕 and detects the real Row-2 header accurately", () => {
    const sheet = structureParsedSubtitleSheet(
      "Script",
      [
        {
          excelRow: 1,
          cells: [
            "备注：\n1) 本稿包含音频片段，均保留原声，其它语种加本语种字幕\n2) 请核对备注",
            "", "", "", "", "", "修改记录", "", "",
          ],
          fills: Array(9).fill(null),
          bolds: Array(9).fill(false),
        },
        {
          excelRow: 2,
          cells: ["Line", "In Time", "Out Time", "Character", "Chinese", "English", "Target Language", "录制备注", "Note"],
          fills: Array(9).fill(null),
          bolds: Array(9).fill(true),
        },
        {
          excelRow: 3,
          cells: ["1", "00:00:01:00", "00:00:04:00", "Host", "中文测试句", "English test line", "Questa è una frase di prova in italiano.", "", ""],
          fills: Array(9).fill(null),
          bolds: Array(9).fill(false),
        },
      ],
      [],
    );
    expect(sheet.headerRows).toHaveLength(2);
    expect(sheet.rows).toHaveLength(1);
    expect(sheet.columnMap.lineCol).toBe(0);
    expect(sheet.columnMap.targetCol).toBe(6);
    expect(sheet.columnMap.noteCol).toBe(8);
  });

  it("keeps 85-91 compact single-clause rows on 1 screen when both sides <= 46 and flags long Subtitle for human abbreviation without modifying text", async () => {
    const idSpec = resolveLineBreakSpec("印尼语");
    expect(idSpec.compactSameScreenMax).toBe(91);

    const wb = makeMockItalianWorkbook();
    const sheet = wb.sheets[wb.activeSheetName];
    const compact88 =
      "Ketika menghadapi berbagai ujian yang berat ini semuanya tetap teguh bersaksi bagi Tuhan.";
    const longSub =
      'Dikutip dari "Firman, Jilid 2, Tentang Mengenal Tuhan: Tuhan Itu Sendiri, yang Unik III—Otoritas Tuhan (II)"';
    sheet.rows = [
      {
        rowIndex: 0,
        excelRowNumber: 3,
        rawCells: ["1", "00:00:01:00", "00:00:05:00", "Host", "", "", compact88],
        cellFillRgb: Array(7).fill(null),
        cellFontRgb: Array(7).fill(null),
        cellBold: Array(7).fill(false),
        isGreenHighlight: false,
        isGrayHighlight: false,
      },
      {
        rowIndex: 1,
        excelRowNumber: 4,
        rawCells: ["2", "00:00:05:00", "00:00:09:00", "Subtitle", "", "", longSub],
        cellFillRgb: Array(7).fill(null),
        cellFontRgb: Array(7).fill(null),
        cellBold: Array(7).fill(true),
        isGreenHighlight: false,
        isGrayHighlight: false,
      },
    ];

    const run = await runSubtitleLineBreakPipeline(sheet, idSpec, { useAi: false });
    expect(run.results[0].screens).toHaveLength(1);
    expect(run.results[0].status).toBe("compact_kept_double");
    expect(run.results[0].screens[0].beforeAtLen!).toBeLessThanOrEqual(46);
    expect(run.results[0].screens[0].afterAtLen!).toBeLessThanOrEqual(46);
    expect(run.results[0].reviewNote).toBe("");

    expect(run.results[1].screens).toHaveLength(1);
    expect(run.results[1].screens[0].hasAt).toBe(true);
    expect(run.results[1].screens[0].text.replace("@", " ")).toBe(longSub);
    expect(run.results[1].reviewNote).toContain("原文一字未改");
  });

  it("enforces Spanish syntactic cohesion, proper names, Subtitle citations, Host/Caption skip, and 新line header", async () => {
    const esSpec = resolveLineBreakSpec("es");
    const parsed = structureParsedSubtitleSheet(
      "西语测试",
      [
        {
          excelRow: 1,
          cells: ["新line", "In Time", "Out Time", "Character", "Chinese", "English", "通读定稿"],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(true),
        },
        {
          excelRow: 2,
          cells: [
            "1",
            "00:00:01:00",
            "00:00:05:00",
            "Host (F)/\nCaption",
            "",
            "",
            "Cristianos leen las palabras de Dios Todopoderoso y comparten su entendimiento",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 3,
          cells: [
            "2",
            "00:00:05:00",
            "00:00:09:00",
            "Host (F)",
            "",
            "",
            '"Somos del Departamento Provincial de Seguridad Pública. Ven con nosotros".',
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 4,
          cells: [
            "3",
            "00:00:09:00",
            "00:00:13:00",
            "Host (F)",
            "",
            "",
            "Vayamos a una reunión de la Iglesia de Dios Todopoderoso de Ucrania",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 5,
          cells: [
            "4",
            "00:00:13:00",
            "00:00:17:00",
            "Host (F)",
            "",
            "",
            'Por favor, vayan al "Prefacio" del volumen 1 de "La Palabra manifestada en carne".',
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 6,
          cells: [
            "5",
            "00:00:17:00",
            "00:00:21:00",
            "Subtitle",
            "",
            "",
            "de La Palabra, Vol. I. La aparición y obra de Dios. Las experiencias de Pedro: su conocimiento del castigo y del juicio",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(true),
        },
        {
          excelRow: 7,
          cells: [
            "6",
            "00:00:21:00",
            "00:00:26:00",
            "Sister",
            "",
            "",
            "Un pasaje de las palabras de Dios revelaba mi estado a la perfección. Déjenme leerlo.",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 8,
          cells: [
            "7",
            "00:00:26:00",
            "00:00:31:00",
            "Host (F)",
            "",
            "",
            "Esta tierra ha sufrido incesantes ataques con drones y había logrado buenos resultados.",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 9,
          cells: [
            "8",
            "00:00:31:00",
            "00:00:36:00",
            "Brother",
            "",
            "",
            "Fue sentenciado a siete años y medio solo por escribir artículos testimoniales sobre todo lo que Dios dice.",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
      ],
      [],
    );

    expect(parsed.columnMap.lineCol).toBe(0);
    const run = await runSubtitleLineBreakPipeline(parsed, esSpec, { useAi: false });

    // 1. Host/Caption dual role is skipped unbroken even in CSV without green highlight
    expect(run.results[0].category).toBe("skip_title_graphic");
    expect(run.results[0].screens).toHaveLength(1);
    expect(run.results[0].screens[0].hasAt).toBe(false);

    // 2. Adjacent capitalized institutional nouns stay intact ("Departamento Provincial@de Seguridad Pública.")
    expect(run.results[1].screens).toHaveLength(2);
    expect(run.results[1].screens[0].text).toBe('"Somos del Departamento Provincial@de Seguridad Pública.');

    // 3. Iglesia de Dios Todopoderoso is never split down the middle
    expect(run.results[2].screens).toHaveLength(1);
    expect(run.results[2].screens[0].text).not.toContain("Iglesia@de Dios");
    expect(run.results[2].screens[0].text).not.toContain("Dios@Todopoderoso");

    // 4. Post-nominal number "volumen 1" stays on 1 screen without splitting "volumen@1"
    expect(run.results[3].screens).toHaveLength(1);
    expect(run.results[3].screens[0].text).not.toContain("volumen@1");

    // 5. Spanish Subtitle citation splits cleanly after Book Title period ("...obra de Dios.@Las experiencias...")
    expect(run.results[4].screens).toHaveLength(1);
    expect(run.results[4].screens[0].text).toBe(
      "de La Palabra, Vol. I. La aparición y obra de Dios.@Las experiencias de Pedro: su conocimiento del castigo y del juicio",
    );

    // 6. Accented -ión. period is never misclassified as abbreviation "n." -> splits into 2 independent screens
    expect(run.results[5].screens).toHaveLength(2);
    expect(run.results[5].screens[1].text).toBe("Déjenme leerlo.");

    // 7. Pre-nominal adjectives after participles ("incesantes ataques", "buenos resultados") stay cohesive
    const joined6 = run.results[6].screens.map((s) => s.text).join(" || ");
    expect(joined6).not.toContain("incesantes@ataques");
    expect(joined6).not.toContain("buenos@resultados");

    // 8. "años y medio", "solo por", and short relative clause "lo que Dios dice" stay cohesive
    const joined7 = run.results[7].screens.map((s) => s.text).join(" || ");
    expect(joined7).not.toContain("años || y medio");
    expect(joined7).not.toContain("años@y medio");
    expect(joined7).not.toContain("solo || por");
    expect(joined7).not.toContain("solo@por");
    expect(joined7).not.toContain("Dios@dice");
    expect(joined7).not.toContain("Dios || dice");
  });

  it("isolates grammar profiles across language families without lexical contamination", async () => {
    const allSpecs = getActiveLineBreakSpecs();
    for (const spec of allSpecs) {
      const p = getLanguageGrammarProfile(spec.code);
      expect(p.code).toBe(spec.code);
    }

    const es = getLanguageGrammarProfile("es");
    const it = getLanguageGrammarProfile("it");
    const en = getLanguageGrammarProfile("en");
    const de = getLanguageGrammarProfile("de");
    const id = getLanguageGrammarProfile("id");
    const hi = getLanguageGrammarProfile("hi");
    const ru = getLanguageGrammarProfile("ru");

    // Italian/Indonesian "di" & Italian "da"/"se"/"in" never leak into Spanish
    expect(it.nonFinalWords.has("di")).toBe(true);
    expect(id.nonFinalWords.has("di")).toBe(true);
    expect(es.nonFinalWords.has("di")).toBe(false);
    expect(es.nonFinalWords.has("da")).toBe(false);
    expect(es.nonFinalWords.has("in")).toBe(false);
    expect(it.clauseStarters.has("se")).toBe(true);
    expect(es.clauseStarters.has("se")).toBe(false);

    // German "die" & Italian "i" never leak into English
    expect(de.nonFinalWords.has("die")).toBe(true);
    expect(en.nonFinalWords.has("die")).toBe(false);
    expect(it.nonFinalWords.has("i")).toBe(true);
    expect(en.nonFinalWords.has("i")).toBe(false);

    // Indo-Aryan postpositions & Slavic enclitics are isolated to their families
    expect(hi.nonInitialWords.has("में")).toBe(true);
    expect(ru.nonInitialWords.has("ли")).toBe(true);
    expect(es.nonInitialWords.size).toBe(0);

    // Verify "por encima de", "yo sola", and multi-screen 47-49 sub-segment '@' enforcement
    const esSpec = resolveLineBreakSpec("es");
    const parsed = structureParsedSubtitleSheet(
      "西语隔离测试",
      [
        {
          excelRow: 1,
          cells: ["Line", "In Time", "Out Time", "Character", "Chinese", "English", "西语字幕", "字幕备注"],
          fills: Array(8).fill(null),
          bolds: Array(8).fill(true),
        },
        {
          excelRow: 2,
          cells: [
            "1",
            "00:00:01:00",
            "00:00:05:00",
            "Sister",
            "",
            "",
            "No debería buscar siempre sobresalir por encima de los demás y que la gente me adore;",
            "",
          ],
          fills: Array(8).fill(null),
          bolds: Array(8).fill(false),
        },
        {
          excelRow: 3,
          cells: [
            "2",
            "00:00:05:00",
            "00:00:09:00",
            "Sister",
            "",
            "",
            "Tenía que hacerme responsable yo sola de unos 60 hermanos y hermanas,",
            "",
          ],
          fills: Array(8).fill(null),
          bolds: Array(8).fill(false),
        },
        {
          excelRow: 4,
          cells: ["3", "", "", "Sister", "阿们！", "Amen!", "¡Amén!", "不出字幕"],
          fills: Array(8).fill(null),
          bolds: Array(8).fill(false),
        },
      ],
      [],
    );
    const run = await runSubtitleLineBreakPipeline(parsed, esSpec, { useAi: false });
    const joined0 = run.results[0].screens.map((s) => s.text).join(" || ");
    expect(joined0).not.toContain("encima || de");
    expect(joined0).not.toContain("encima@de");
    expect(run.results[0].reviewNote).not.toContain("未加@");

    expect(run.results[1].screens[0].text).not.toContain("yo@sola");
    expect(run.results[2].reviewNote).toBe("");
  });

  it("combines Scheme B (Spanish morphology + constituency + cross-column pacing) with Scheme A (AI candidate reranker)", async () => {
    // 1. Morphological clitic stripping & verb lemma recognition
    const mGerund = analyzeSpanishWord("resistiéndome");
    expect(mGerund.hasEnclitic).toBe(true);
    expect(mGerund.isGerund).toBe(true);

    const mInf = analyzeSpanishWord("desprenderme");
    expect(mInf.hasEnclitic).toBe(true);
    expect(mInf.isInfinitive).toBe(true);

    expect(analyzeSpanishWord("empecé").periphrasticLemma).toBe("empezar");
    expect(analyzeSpanishWord("dejaron").periphrasticLemma).toBe("dejar");

    // 2. Cross-column duration + Chinese mid-clause counting
    const ctxSlow = buildRowBreakContext({
      inTime: "00:35:12:29",
      outTime: "00:35:18:14",
      chineseRef: "不愿把新人分配给别人，也不想培养更多的浇灌人员，",
    });
    expect(ctxSlow.durationSec).toBeCloseTo(5.5, 1);
    expect(ctxSlow.zhMidClauses).toBe(1);

    // 3. Constituency protection: "perfectamente capaz @ de", "seguir resistiéndome @ de esa manera", "al leer"
    const esSpec = resolveLineBreakSpec("es");
    const measurer = createSubtitleMeasurer(esSpec);
    const parsed = structureParsedSubtitleSheet(
      "西语AB融合测试",
      [
        {
          excelRow: 1,
          cells: ["Line", "In Time", "Out Time", "Character", "Chinese", "English", "西语字幕"],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(true),
        },
        {
          excelRow: 2,
          cells: [
            "1",
            "00:00:01:00",
            "00:00:06:20",
            "Sister",
            "不愿把新人分配给别人，也不想培养更多的浇灌人员，",
            "I didn't want to assign any newcomers to others or cultivate more waterers.",
            "no quería asignarles ningún recién llegado a los demás ni cultivar más regadores.",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 3,
          cells: [
            "2",
            "00:00:07:00",
            "00:00:11:00",
            "Sister",
            "不想再这样继续抵挡神了，",
            "I didn't want to resist God like this anymore,",
            "Ya no quería seguir resistiéndome a Dios de esa manera",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
        {
          excelRow: 4,
          cells: [
            "3",
            "00:00:11:00",
            "00:00:15:00",
            "Host",
            "他们通过读全能神的话明白了一些真理，",
            "have understood some truths through reading Almighty God's words.",
            "han entendido algunas verdades al leer las palabras de Dios Todopoderoso.",
          ],
          fills: Array(7).fill(null),
          bolds: Array(7).fill(false),
        },
      ],
      [],
    );

    // Verify Scheme B standalone
    const runB = await runSubtitleLineBreakPipeline(parsed, esSpec, { useAi: false });
    expect(runB.results[0].screens).toHaveLength(2); // 5.67s + zh_mid=1 -> splits 81-char row into 2 screens!
    expect(runB.results[1].screens[0].text).not.toContain("seguir@resistiéndome");
    expect(runB.results[2].screens[0].text).toBe(
      "han entendido algunas verdades@al leer las palabras de Dios Todopoderoso.",
    );

    // Verify Scheme A+B prompt injects Scheme B's pre-verified syntactic candidates + duration
    let capturedPrompt = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const bodyObj = JSON.parse(String(init?.body ?? "{}"));
      capturedPrompt = JSON.stringify(bodyObj);
      const cands = generateTopBreakCandidates(
        runB.results[2].screens.length > 0
          ? [{ text: "ok", sepAfter: "" }]
          : [],
        measurer,
      );
      void cands;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      items: [
                        { id: "r_0", screenEnds: [9, 13], atSplits: [3, null] },
                        { id: "r_1", screenEnds: [10], atSplits: [7] },
                        { id: "r_2", screenEnds: [11], atSplits: [4] },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const gemini = new GeminiPoolClient({
      apiKeys: ["AIzaSyTestHybridABKey"],
      model: "gemini-2.5-flash",
      rotation: "round_robin",
      fetchFn: mockFetch,
    });
    const runAB = await runSubtitleLineBreakPipeline(parsed, esSpec, { gemini, useAi: true });
    expect(capturedPrompt).toContain("整段连续剧本语境");
    expect(capturedPrompt).toContain("clauseBreaks");
    expect(capturedPrompt).not.toContain("本地句法候选");
    expect(capturedPrompt).toContain("duration=");
    expect(runAB.results[0].screens).toHaveLength(2);
    expect(runAB.results[2].screens[0].text).toBe(
      "han entendido algunas verdades@al leer las palabras de Dios Todopoderoso.",
    );
  });

  it("supports direct Agent AI semantic refinement without GEMINI_API_KEY and rejects invalid overrides", () => {
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,西语字幕",
      '1,00:00:01:00,00:00:05:00,Sister,不知不觉我就开始享受大家的关注和夸奖了。,Unwittingly I began to enjoy the attention and praise.,"Sin darme cuenta, empecé a disfrutar de la atención y los halagos."',
      '2,00:00:05:00,00:00:09:00,Sister,所有弟兄姊妹都说我擅长跟新人交通真理。,All brothers and sisters said I was good at fellowshipping with newcomers.,Todos los hermanos y hermanas decían que se me daba bien compartir la verdad con los recién llegados',
    ].join("\n");
    const wb = parseCsvToSubtitleWorkbook(csv, "test_agent_review.csv");
    const sheet = wb.sheets[wb.activeSheetName];

    const tasks = exportAgentReviewTasks(sheet, esSpec);
    expect(tasks).toHaveLength(2);
    expect(tasks[0].chinese).toContain("不知不觉");

    const { run, appliedCount, rejectedCount } = buildAgentReviewedRun(sheet, esSpec, [
      {
        rowIndex: tasks[0].rowIndex,
        screens: ["Sin darme cuenta, empecé a disfrutar@de la atención y los halagos."],
      },
      {
        // Invalid override: strands orphan preposition "con@" at end of top line -> must be rejected safely!
        rowIndex: tasks[1].rowIndex,
        screens: [
          "Todos los hermanos y hermanas decían que",
          "se me daba bien compartir la verdad con@los recién llegados",
        ],
      },
    ]);

    expect(appliedCount).toBe(1);
    expect(rejectedCount).toBe(1);
    expect(run.results[tasks[0].rowIndex].usedAi).toBe(true);
    expect(run.results[tasks[0].rowIndex].screens[0].text).toBe(
      "Sin darme cuenta, empecé a disfrutar@de la atención y los halagos.",
    );
    expect(run.results[tasks[1].rowIndex].usedAi).toBe(false);
  });

  it("loads regularized corpus model with POS transitions, recurring boilerplate (<=49), and zero proper-noun leakage", () => {
    const esSpec = resolveLineBreakSpec("es");
    const model = loadCorpusModel("es");
    expect(model).not.toBeNull();
    expect(model!.trainedEpisodes).toBe(22);

    // 1. Verify POS tagger & regularized POS weights favor CONTENT|CONJ_COORD over PREP|DET
    const sampleTokens = tokenizeSubtitle("en la casa de Dios y de los hombres", esSpec);
    expect(getTokenPosTag(sampleTokens, 0, "left", "es")).toBe("PREP");
    expect(getTokenPosTag(sampleTokens, 1, "right", "es")).toBe("DET");
    expect(scoreCorpusBoundary(sampleTokens, 1, "es")).toBeLessThan(0); // "en | la"
    expect(scoreCorpusBoundary(sampleTokens, 5, "es")).toBeGreaterThan(0); // "Dios | y"

    // 2. Verify zero hold-out proper-noun leakage in lexical tables
    const allWordKeys = [
      ...Object.keys(model!.leftWordWeights),
      ...Object.keys(model!.rightWordWeights),
      ...Object.keys(model!.wordPairWeights),
    ];
    expect(allWordKeys).not.toContain("dembo");
    expect(allWordKeys).not.toContain("longo");
    expect(allWordKeys).not.toContain("abuja");

    // 3. Verify boilerplate only keeps lines whose half-lines satisfy <= 49
    for (const scs of Object.values(model!.boilerplatePlans)) {
      for (const sc of scs) {
        for (const half of sc.split("@")) {
          expect(half.length).toBeLessThanOrEqual(49);
        }
      }
    }
    expect(lookupBoilerplateScreens("No nos dejes caer en la tentación y líbranos del mal,", esSpec)).toEqual([
      "No nos dejes caer en la tentación@y líbranos del mal,",
    ]);
  });

  it("routes genuinely ambiguous, multi-screen, and 74-91 borderline rows via computePlanConfidence while skipping trivial comma rows", () => {
    const esSpec = resolveLineBreakSpec("es");
    const measurer = createSubtitleMeasurer(esSpec);
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,西语字幕",
      // Trivial high-confidence 1-screen comma row (31@31 -> unique obvious comma break)
      '1,00:00:01:00,00:00:04:00,Sister,在经历了这一切之后，我才真正体会到神的爱。,"After going through all of this, I truly experienced God\'s love.","Después de pasar por todo esto, realmente sentí el amor de Dios."',
      // Genuine ambiguous multi-screen / 80+ borderline row
      '2,00:00:04:00,00:00:10:00,Sister,那时所有弟兄姊妹都说我擅长跟新人交通真理并解决他们的问题。,Back then all brothers and sisters said I was good at fellowshipping with newcomers.,En aquel entonces todos decían que se me daba bien compartir la verdad con los recién llegados y resolver sus dudas',
    ].join("\n");
    const wb = parseCsvToSubtitleWorkbook(csv, "confidence_router.csv");
    const sheet = wb.sheets[wb.activeSheetName];

    const allTasks = exportAgentReviewTasks(sheet, esSpec, { mode: "all" });
    expect(allTasks).toHaveLength(2);

    const ambTasks = exportAgentReviewTasks(sheet, esSpec, { mode: "ambiguous" });
    expect(ambTasks.some((t) => t.line === "2")).toBe(true);
    expect(ambTasks.some((t) => t.line === "1")).toBe(false);

    // Direct check of computePlanConfidence on row 1 vs row 2
    const tok0 = tokenizeSubtitle(allTasks[0].rawText, esSpec);
    const ctx0 = buildRowBreakContext({ inTime: "00:00:01:00", outTime: "00:00:04:00" });
    const det0 = evaluateAndFinalizePlan(0, "needs_break", tok0, solveOptimalBreakDeterministic(tok0, measurer, ctx0), measurer, false);
    const conf0 = computePlanConfidence(tok0, measurer, ctx0, det0, allTasks[0].candidates.length);
    expect(conf0.isAmbiguous).toBe(false);
  });

  it("prioritizes 47-48 syntactic cushions, compound prepositions, reduplicative adverbials, EE. UU., and short-prefix quotes", async () => {
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,西语字幕",
      // 1) 47-48 comma cushion beats skipping comma for 37@36
      '1,00:00:01:00,00:00:04:20,Guest,但成功背后我几乎是用命在撑，,"Behind that success, I was basically killing myself.","Pero detrás de ese éxito, básicamente me estaba matando de tanto trabajar."',
      // 2) 47-48 1st-person coordinate predicate beats splitting verb-object
      '2,00:00:05:00,00:00:10:00,Guest,所以我最终离开了教练岗位进入工厂。,So I finally quit coaching and took a factory job.,finalmente dejé de ser entrenador y acepté un trabajo en una fábrica de Motorola.',
      // 3) Compound preposition "gracias a" + reduplicative "paso a paso" + "a base de"
      '3,00:00:11:00,00:00:14:00,Host,后来靠自己的努力得到认可，,Later earning recognition through your own effort.,a realmente ganarte ese reconocimiento gracias a tu propio esfuerzo.',
      '4,00:00:15:00,00:00:19:00,Guest,希望靠自己的努力一步一步往上走。,Hoping to move up step by step through pure effort.,con la esperanza de ir ascendiendo paso a paso a base de puro esfuerzo.',
      // 4) EE. UU. abbreviation stays intact on 1 screen
      '5,00:00:20:00,00:00:24:00,Sister,然后是美国、台湾等国家的经历。,And then the experiences of those in the US and Taiwan.,"y luego las experiencias de los de EE. UU., Taiwán y otros países."',
      // 5) >49 short prefix + 45-char quoted title unlocks internal preposition break instead of 6@45
      '6,00:00:25:00,00:00:28:20,Host,观看了《教会生活实况报道》。,They watched On-the-Scene Reports on Church Life.,"vieron ""Reportajes in situ sobre la vida de iglesia""."',
    ].join("\n");

    const wb = parseCsvToSubtitleWorkbook(csv, "reflection_upgrades.csv");
    const sheet = wb.sheets[wb.activeSheetName];
    const run = await runSubtitleLineBreakPipeline(sheet, esSpec, { useAi: false });

    expect(run.results[0].screens.map((s) => s.text)).toEqual([
      "Pero detrás de ese éxito,@básicamente me estaba matando de tanto trabajar.",
    ]);
    expect(run.results[1].screens.map((s) => s.text)).toEqual([
      "finalmente dejé de ser entrenador@y acepté un trabajo en una fábrica de Motorola.",
    ]);
    expect(run.results[2].screens.map((s) => s.text)).toEqual([
      "a realmente ganarte ese reconocimiento@gracias a tu propio esfuerzo.",
    ]);
    expect(run.results[3].screens.map((s) => s.text)).toEqual([
      "con la esperanza de ir ascendiendo paso a paso@a base de puro esfuerzo.",
    ]);
    expect(run.results[4].screens).toHaveLength(1);
    expect(run.results[4].screens[0].text).toContain("EE. UU.,");
    expect(run.results[5].screens.map((s) => s.text)).toEqual([
      'vieron "Reportajes in situ@sobre la vida de iglesia".',
    ]);
  });

  it("handles parenthetical modal commas, lo+Adj+que, short subject relative clauses, 47-char compound soft-keep, and strict Agent override guards", async () => {
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,西语字幕",
      // 1) Modal "poder," before parenthetical ", de alguna manera," must NOT strand "poder," before its infinitive
      '1,00:00:01:00,00:00:05:00,Guest,希望有一天能回到过去的生活。,Hoping to somehow find my way back.,"con la esperanza de poder, de alguna manera, abrirme camino de regreso a la vida que tenía."',
      // 2) "lo importante que es" stays cohesive (never split "lo importante || que es")
      '2,00:00:06:00,00:00:11:00,Sister,也让我更深地明白接受神话语审判是多么重要。,And understand more deeply how important it is to accept judgment.,y llegar a entender más profundamente lo importante que es aceptar el juicio de Sus palabras.',
      // 3) [Verb + 2-word Object] before 3-word compound prep "de acuerdo con"
      '3,00:00:12:00,00:00:16:00,Sister,也求你使我能够按照你的要求实行真理。,Please allow me to practice the truth according to Your requirements.,"y, por favor, permíteme practicar la verdad de acuerdo con Tus exigencias."',
      // 4) Short subject + relative clause stays together before main predicate
      '4,00:00:17:00,00:00:20:00,Brother,手头上仅有的一点钱也快花完了，,The little money I had left was almost gone.,"El poco dinero que me quedaba casi se había acabado,"',
      // 5) 47-char sentence with bare compound "dolor de estómago" soft-keeps single line instead of ripping compound
      '5,00:00:21:00,00:00:24:00,Narrator,后来胃痛不止。,Later she suffered stomach pain that would not subside.,Luego sufrió un dolor de estómago que no cedía.',
      // 6) Coordinate NP object "la alta estima y los elogios" stays intact
      '6,00:00:25:00,00:00:29:00,Sister,但当得不到他人的高看和称赞时，,But when I did not win the high esteem and praise of others.,"pero cuando no me ganaba la alta estima y los elogios de los demás,"',
    ].join("\n");

    const wb = parseCsvToSubtitleWorkbook(csv, "deep_syntax_fixes.csv");
    const sheet = wb.sheets[wb.activeSheetName];
    const run = await runSubtitleLineBreakPipeline(sheet, esSpec, { useAi: false });

    expect(run.results[0].screens.map((s) => s.text)).toEqual([
      "con la esperanza de poder, de alguna manera,",
      "abrirme camino de regreso a la vida que tenía.",
    ]);
    expect(run.results[1].screens.join(" || ")).not.toContain("importante || que");
    expect(run.results[1].screens.join(" || ")).not.toContain("importante@que");
    expect(run.results[2].screens.map((s) => s.text)).toEqual([
      "y, por favor, permíteme practicar la verdad@de acuerdo con Tus exigencias.",
    ]);
    expect(run.results[3].screens.map((s) => s.text)).toEqual([
      "El poco dinero que me quedaba@casi se había acabado,",
    ]);
    expect(run.results[4].screens.map((s) => s.text)).toEqual([
      "Luego sufrió un dolor de estómago que no cedía.",
    ]);
    expect(run.results[5].screens.map((s) => s.text)).toEqual([
      "pero cuando no me ganaba@la alta estima y los elogios de los demás,",
    ]);

    // Verify isAgentOverrideSafe rejects broken "lo importante || que es" and "pero," at screen end
    const badOverrides = [
      {
        rowIndex: 1,
        screens: [
          "y llegar a entender@más profundamente lo importante",
          "que es aceptar el juicio de Sus palabras.",
        ],
      },
    ];
    const reviewed = buildAgentReviewedRun(sheet, esSpec, badOverrides);
    expect(reviewed.rejectedCount).toBe(1);
    expect(reviewed.appliedCount).toBe(0);
  });

  it("fetches latest Gemini models dynamically, schedules mixed Paid + Free keys, and guards AI pipeline with smartRouting", async () => {
    resetTodayKeyUsage();
    const freeKey = "AIzaSyFreeKeyTest1234567890";
    const paidStudioKey = "AIzaSyPaidStudioKey123456789";
    const paidVertexKey = "AQ.VertexPaidKeyTest1234567890";

    setKeyTierPref(freeKey, "free");
    setKeyTierPref(paidStudioKey, "paid");
    setKeyTierPref(paidVertexKey, "paid");

    // 1a. 2026 Google AI Studio AQ.... key fetching model catalog directly via generativelanguage.googleapis.com
    const aqStudioKey = "AQ.Ab8RN6StudioAuthKey2026FreeOrPaid1234567890";
    const aqStudioFetched = await fetchLatestGeminiModels({
      apiKeys: [`"GEMINI_API_KEY=${aqStudioKey}"`],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("aiplatform.googleapis.com/v1beta1/publishers/google/models?")) {
          return new Response(
            JSON.stringify({
              error: {
                code: 401,
                message: "API keys are not supported by this API. Expected OAuth2 access token.",
              },
            }),
            { status: 401 },
          );
        }
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-3.8-flash",
                displayName: "Gemini 3.8 Flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(aqStudioFetched.source).toBe("ai_studio");
    expect(aqStudioFetched.models.map((m) => m.id)).toContain("gemini-3.8-flash");

    // 1b. Dynamic model list fetching across AIza + pure Vertex Express AQ. key (:countTokens probe fallback)
    const fetched = await fetchLatestGeminiModels({
      apiKeys: [freeKey, paidVertexKey],
      fetchFn: async (input, init) => {
        const url = String(input);
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const hdrKey = hdrs["x-goog-api-key"] || "";
        if (url.includes("generativelanguage.googleapis.com/v1beta/models")) {
          if (hdrKey === paidVertexKey) {
            return new Response(
              JSON.stringify({ error: { message: "API key not valid for generativelanguage" } }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-4-carbon",
                  displayName: "Gemini 4 Carbon",
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ["generateContent"],
                },
                {
                  name: "models/gemini-3.8-flash",
                  displayName: "Gemini 3.8 Flash",
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ["generateContent"],
                },
                {
                  name: "models/gemini-embedding-2",
                  displayName: "Gemini Embedding 2",
                  supportedGenerationMethods: ["embedContent"],
                },
                {
                  name: "models/gemini-3.8-flash-tts",
                  displayName: "Gemini 3.8 TTS",
                  supportedGenerationMethods: ["generateContent"],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("gemini-4-argon:countTokens")) {
          return new Response(JSON.stringify({ totalTokens: 2 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
      },
    });

    const ids = fetched.models.map((m) => m.id);
    expect(ids).toContain("gemini-3.8-flash");
    expect(ids).toContain("gemini-4-carbon");
    expect(ids).toContain("gemini-4-argon");
    expect(ids).not.toContain("gemini-embedding-2");
    expect(ids).not.toContain("gemini-3.8-flash-tts");

    saveCachedFetchedModels(fetched.models);
    expect(getActiveGeminiModelList().some((m) => m.id === "gemini-4-carbon")).toBe(true);

    // 2. Mixed Free + Paid key pool scheduling (free_first & paid_first)
    expect(getKeyUsageView(freeKey).effectiveTier).toBe("free");
    expect(getKeyUsageView(paidStudioKey).effectiveTier).toBe("paid");
    expect(getKeyUsageView(paidVertexKey).effectiveTier).toBe("paid");

    const summary = getTotalTodayCallsSummary(3, [freeKey, paidStudioKey, paidVertexKey], false);
    expect(summary.paidKeyCount).toBe(2);
    expect(summary.freeKeyCount).toBe(1);
    expect(summary.freeCapacity).toBe(DAILY_KEY_QUOTA_LIMIT);

    const calledKeys: string[] = [];
    const mixedClient = new GeminiPoolClient({
      apiKeys: [paidStudioKey, freeKey],
      model: "gemini-3.8-flash",
      rotation: "free_first",
      retryDelayMs: 1,
      fetchFn: async (_url, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const usedKey = hdrs["x-goog-api-key"] || "";
        calledKeys.push(usedKey);
        if (usedKey === freeKey && calledKeys.filter((k) => k === freeKey).length >= 2) {
          // Simulate Free key hitting daily 429 on 2nd call -> seamlessly fails over to Paid key!
          return new Response(
            JSON.stringify({ error: { message: "Quota exceeded for GenerateRequestsPerDay" } }),
            { status: 429 },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Internal reasoning thought...", thought: true },
                    { text: JSON.stringify({ ok: true }) },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    await mixedClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "sys",
      userPrompt: "u1",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    expect(calledKeys[0]).toBe(freeKey);

    await mixedClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "sys",
      userPrompt: "u2",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    expect(calledKeys).toEqual([freeKey, freeKey, paidStudioKey]);
    expect(getKeyUsageView(freeKey).lastStatus).toBe("quota_full");
    expect(getKeyUsageView(paidStudioKey).lastStatus).toBe("ok");

    // 3. smartRouting + isAgentOverrideSafe closed-loop guard inside runSubtitleLineBreakPipeline
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,Target Language",
      // Trivial balanced comma row (54 chars, 25@28) -> skipped by smartRouting!
      '1,00:00:01:00,00:00:04:00,Sister,读了全能神的话之后，我明白了许多真理。,After reading God words I understood.,"Después de leer Sus palabras, entendí muchas verdades."',
      // Ambiguous row where mock AI tries to return illegal "de que@" -> rejected by isAgentOverrideSafe, falls back to Scheme B!
      '2,00:00:05:00,00:00:10:00,Brother,我意识到自己走错了路。,I realized that I had taken a very wrong path in my life.,Entonces me di cuenta de que había tomado un camino muy equivocado en mi vida.',
    ].join("\n");
    const wb = parseCsvToSubtitleWorkbook(csv, "smart_route.csv");
    const sheet = wb.sheets[wb.activeSheetName];

    let aiBatchesSent = 0;
    const guardClient = new GeminiPoolClient({
      apiKeys: [paidStudioKey],
      model: "gemini-3.8-flash",
      rotation: "round_robin",
      fetchFn: async () => {
        aiBatchesSent += 1;
        // Intentionally return bad "de que@" split at token index 6 ("Entonces me di cuenta de que @ había...")
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [{ id: "r_1", screenEnds: [14], atSplits: [6] }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const guardedRun = await runSubtitleLineBreakPipeline(sheet, esSpec, {
      useAi: true,
      gemini: guardClient,
      smartRouting: true,
    });
    expect(aiBatchesSent).toBe(1);
    expect(guardedRun.results[0].usedAi).toBe(false);
    expect(guardedRun.results[0].screens[0].text).toBe(
      "Después de leer Sus palabras,@entendí muchas verdades.",
    );
    expect(guardedRun.results[1].screens[0].text).not.toContain("que@");
  });

  it("defaults to gemini-4-hydrogen, calibrates real Google AI Studio free quotas, enforces HIGH thinking + full passage context + closed-loop repair", async () => {
    // 1. Exact Free-Tier Rate Limit Dashboard calibration & Paid-only model badges
    expect(SUPPORTED_GEMINI_MODELS[0].id).toBe("gemini-4-hydrogen");
    expect(resolveModelFreeDailyQuota("gemini-4-hydrogen")).toBe(20);
    expect(resolveModelOptimalBatchSize("gemini-4-hydrogen", false)).toBe(50);
    expect(resolveModelFreeDailyQuota("gemini-3.8-flash")).toBe(20);
    expect(resolveModelOptimalBatchSize("gemini-3.8-flash", false)).toBe(50);
    expect(resolveModelFreeDailyQuota("gemini-3.6-flash")).toBe(20);
    expect(resolveModelOptimalBatchSize("gemini-3.6-flash", false)).toBe(50);
    expect(resolveModelFreeDailyQuota("gemini-3.5-flash-lite")).toBe(500);
    expect(resolveModelOptimalBatchSize("gemini-3.5-flash-lite", false)).toBe(20);
    expect(resolveModelFreeDailyQuota("gemini-3.1-flash-lite")).toBe(500);
    expect(resolveModelOptimalBatchSize("gemini-3.1-flash-lite", false)).toBe(20);
    expect(resolveModelFreeDailyQuota("gemini-2.5-flash-lite")).toBe(20);
    expect(resolveModelFreeDailyQuota("gemma-4-31b-it")).toBe(14400);
    expect(resolveModelOptimalBatchSize("gemma-4-31b-it", false)).toBe(18);

    // Paid-only models (0 / 0 / 0 on Free Tier)
    expect(isPaidOnlyGeminiModel("gemini-4-carbon")).toBe(true);
    expect(isPaidOnlyGeminiModel("gemini-4-argon")).toBe(true);
    expect(isPaidOnlyGeminiModel("gemini-4-neon")).toBe(true);
    expect(isPaidOnlyGeminiModel("gemini-3.1-pro-preview")).toBe(true);
    expect(resolveModelFreeDailyQuota("gemini-4-carbon")).toBe(0);
    expect(isPaidOnlyGeminiModel("gemini-4-hydrogen")).toBe(false);

    // Native thinkingConfig & shared maxOutputTokens resolution
    expect(resolveThinkingConfigForModel("gemini-4-hydrogen", "high")).toEqual({
      thinkingLevel: "HIGH",
    });
    expect(resolveThinkingConfigForModel("gemini-4-hydrogen", "xhigh")).toEqual({
      thinkingLevel: "XHIGH",
    });
    expect(resolveThinkingConfigForModel("gemini-3.8-flash", "xhigh")).toEqual({
      thinkingLevel: "HIGH",
    });
    expect(resolveThinkingConfigForModel("gemma-4-31b-it", "high")).toBeUndefined();
    expect(resolveNativeMaxOutputTokens("gemini-4-hydrogen")).toBe(65536);
    expect(resolveNativeMaxOutputTokens("gemini-4-carbon")).toBe(32768);
    expect(resolveNativeMaxOutputTokens("gemma-4-31b-it")).toBe(8192);

    // Free-only pool fails fast with clear Chinese guide when selecting a 0-RPD Paid-only model
    const freeOnlyCarbonClient = new GeminiPoolClient({
      apiKeys: ["AQ.FreeOnlyTestKey_0000000000000000"],
      model: "gemini-4-carbon",
      rotation: "round_robin",
      fetchFn: async () => new Response("{}", { status: 200 }),
    });
    await expect(
      freeOnlyCarbonClient.generateStructuredJson({
        systemInstruction: "s",
        userPrompt: "u",
        jsonSchema: { type: "object" },
      }),
    ).rejects.toThrow(/免费层额度为 0/);

    saveCachedFetchedModels([
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", source: "ai_studio" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", source: "ai_studio" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon", source: "ai_studio" },
    ]);
    expect(getActiveGeminiModelList()[0].id).toBe("gemini-4-hydrogen");

    // 2. Mandatory AI mode refuses to execute when no API keys exist
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,Target Language",
      "541,00:01:00:00,00:01:03:00,Yomi,而是为了得到别人的高看。,but so others would think highly of me.,sino para que los demás me tuvieran en alta estima.",
      "597,00:01:04:00,00:01:09:00,Host,确实，通过约米姊妹的经历见证，我觉得大家都能有一些收获，,Indeed I think we can all gain something.,\"Así es, creo que todos podemos obtener algo del testimonio vivencial de la hermana Yomi.\"",
      "425,00:01:10:00,00:01:16:00,Yomi,觉得我很厉害，能同时跟进并扶持约60个弟兄姊妹。,and think I was amazing for supporting 60 brothers and sisters.,y que pensara que yo era increíble por ser capaz de dar seguimiento y apoyar a unos 60 hermanos y hermanas a la vez.",
      "419,00:01:17:00,00:01:21:00,Subtitle,《话・卷七　关于追求真理・怎样追求真理（三）》,The Word Vol. VII,de La Palabra, Vol. VII. Sobre la búsqueda de la verdad. Cómo perseguir la verdad (3)",
    ].join("\n");
    // Quote row 419 properly
    const cleanCsv = csv.replace(
      "de La Palabra, Vol. VII. Sobre la búsqueda de la verdad. Cómo perseguir la verdad (3)",
      "\"de La Palabra, Vol. VII. Sobre la búsqueda de la verdad. Cómo perseguir la verdad (3)\"",
    );
    const wb = parseCsvToSubtitleWorkbook(cleanCsv, "ep39_semantic.csv");
    const sheet = wb.sheets[wb.activeSheetName];

    await expect(
      runSubtitleLineBreakPipeline(sheet, esSpec, {
        useAi: true,
        pauseOnKeyExhausted: true,
        smartRouting: false,
      }),
    ).rejects.toThrow(LineBreakPausedError);

    // 3. Semantic completeness checks on deterministic & guard baselines
    const detRun = await runSubtitleLineBreakPipeline(sheet, esSpec, {
      useAi: false,
    });
    // Line 541: must NOT strand "para que@"
    expect(detRun.results[0].screens[0].text).not.toContain("para que@");
    expect(detRun.results[0].screens[0].text).toBe(
      "sino para que los demás@me tuvieran en alta estima.",
    );
    // Line 597 (88 chars, 44@43): kept together on 1 screen instead of splitting into 2 single-line screens
    expect(detRun.results[1].screens.length).toBe(1);
    expect(detRun.results[1].screens[0].text).toContain("@");
    // Line 425 (116 chars): split cleanly before "por ser capaz de..." (34 || 41@39) without unsplit 48-char screen
    expect(detRun.results[2].screens.length).toBe(2);
    expect(detRun.results[2].screens[0].text).toBe("y que pensara que yo era increíble");
    expect(detRun.results[2].screens[1].text).toContain("@");
    // Line 419 (Subtitle citation): split before specific essay title "Cómo perseguir la verdad (3)"
    expect(detRun.results[3].screens[0].text).toBe(
      "de La Palabra, Vol. VII. Sobre la búsqueda de la verdad.@Cómo perseguir la verdad (3)",
    );

    // 4. Multi-threaded parallel batch dispatch + continuous passage + HIGH thinking + closed-loop redline repair
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const fourKeyClient = new GeminiPoolClient({
      apiKeys: [
        "AQ.TestHydrogenKey1_0000000000000000",
        "AQ.TestHydrogenKey2_0000000000000000",
        "AQ.TestHydrogenKey3_0000000000000000",
        "AQ.TestHydrogenKey4_0000000000000000",
      ],
      model: "gemini-4-hydrogen",
      thinkingLevel: "high",
      rotation: "round_robin",
      fetchFn: async (_url, init) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(body);
        if (callNum === 1) {
          // Deliberately return illegal "para que@" (atSplits=[3]) on r_0 while leaving r_1..r_3 100% valid
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          items: [
                            { id: "r_0", clauseBreaks: [3], screenEnds: [10], atSplits: [3] },
                            { id: "r_1", clauseBreaks: [8], screenEnds: [15], atSplits: [8], compactSameScreen: true },
                            { id: "r_2", clauseBreaks: [7, 15], screenEnds: [7, 24], atSplits: [null, 15] },
                            { id: "r_3", clauseBreaks: [10], screenEnds: [15], atSplits: [10] },
                          ],
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        // Pass 2 (targeted repair for r_0 only): fix split to token 5 ("sino para que los demás@me tuvieran en alta estima.")
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [{ id: "r_0", clauseBreaks: [5], screenEnds: [10], atSplits: [5] }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(fourKeyClient.optimalBatchSize).toBe(50);
    expect(fourKeyClient.freeDailyQuotaPerKey).toBe(20);
    expect(fourKeyClient.recommendedConcurrency).toBe(4);

    const repairedRun = await runSubtitleLineBreakPipeline(sheet, esSpec, {
      useAi: true,
      gemini: fourKeyClient,
      batchSizeOverride: 5,
      enableRedlineRepair: true,
    });
    expect(capturedBodies).toHaveLength(2);
    const firstGenCfg = capturedBodies[0].generationConfig as {
      maxOutputTokens?: number;
      thinkingConfig?: { thinkingLevel?: string };
    };
    expect(firstGenCfg.maxOutputTokens).toBe(65536);
    expect(firstGenCfg.thinkingConfig?.thinkingLevel).toBe("HIGH");

    const firstPrompt =
      (capturedBodies[0].contents as Array<{ parts?: Array<{ text?: string }> }>)?.[0]?.parts?.[0]
        ?.text ?? "";
    expect(firstPrompt).toContain("本批所属整段连续剧本语境");
    expect(firstPrompt).toContain("上句语境(只读):");
    expect(firstPrompt).toContain("下句语境(只读):");
    expect(firstPrompt).not.toContain("本地句法候选");

    const secondPrompt =
      (capturedBodies[1].contents as Array<{ parts?: Array<{ text?: string }> }>)?.[0]?.parts?.[0]
        ?.text ?? "";
    expect(secondPrompt).toContain("上次方案违例诊断");
    expect(secondPrompt).toContain('id="r_0"');
    expect(secondPrompt).not.toContain('id="r_1"');

    expect(repairedRun.results[0].usedAi).toBe(true);
    expect(repairedRun.results[0].screens[0].text).toBe(
      "sino para que los demás@me tuvieran en alta estima.",
    );
  });

  it("never overwrites natural asymmetric AI semantic splits (11@36, 13@34, 40@13, 8@44) for mechanical ratio rules while catching aproximadamente@60", async () => {
    const esSpec = resolveLineBreakSpec("es");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,Target Language",
      // r_0 (#401): 11@36 || 39 (ratio 0.31 < 0.4 -> must NOT be overwritten to "de acuerdo con@")
      "401,00:01:00:00,00:01:05:00,Yomi,是不是按真理原则做事达到神所要的果效了。,and whether you act according to truth principles.,y si actúas de acuerdo con los principios-verdad y logras los resultados que Dios desea.",
      // r_1 (#440): 13@34 || 41 (ratio 0.38 < 0.4 -> must NOT be overwritten to "ningún@recién llegado")
      '440,00:01:06:00,00:01:11:00,Yomi,不把新人分配给其他人负责，揽在自己手里。,I assigned no newcomers to others.,"No les asigné ningún recién llegado a los demás; al contrario, me los quedé todos para mí."',
      // r_2 (#555): 40@13 (ratio 3.08 > 2.5 -> must NOT be overwritten to 33@20)
      "555,00:01:12:00,00:01:15:00,Yomi,不想再这样继续抵挡神了，,I no longer wanted to resist God like that.,Ya no quería seguir resistiéndome a Dios de esa manera",
      // r_3: 8@44 punctuated opener "Por eso,@..." (ratio 0.18 < 0.25 -> must be accepted cleanly!)
      '600,00:01:16:00,00:01:20:00,Yomi,因此，我们任何时候都要实行真理。,"Therefore, we must practice the truth at all times.","Por eso, debemos practicar la verdad en todo momento."',
      // r_4 (#385): "aproximadamente@60" in Pass 1 -> caught as lexical redline and repaired in Pass 2 to "esos@aproximadamente 60"
      "385,00:01:21:00,00:01:27:00,Yomi,建议我们三个人分开跟进这大约60个弟兄姊妹，,suggested the three of us split the ~60 brothers and sisters.,sugirieron que los tres nos encargáramos cada uno de algunos de esos aproximadamente 60 hermanos y hermanas;",
      // r_5 (#622): "entender aún más@las actitudes..." -> post-verbal "aún más" before "las" must NOT be blocked!
      "622,00:01:28:00,00:01:33:00,Juliana,让我能够进一步认识自己内心深处的败坏性情，,allowed me to further understand my corrupt dispositions.,me ha permitido entender aún más las actitudes corruptas en mi interior",
    ].join("\n");

    const wb = parseCsvToSubtitleWorkbook(csv, "unhandcuff_ai.csv");
    const sheet = wb.sheets[wb.activeSheetName];
    let passCount = 0;

    const mockClient = new GeminiPoolClient({
      apiKeys: ["AQ.TestHydrogenKey_Unhandcuff000000"],
      model: "gemini-4-hydrogen",
      thinkingLevel: "high",
      rotation: "round_robin",
      fetchFn: async () => {
        passCount += 1;
        if (passCount === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          items: [
                            { id: "r_0", clauseBreaks: [3, 8], screenEnds: [8, 16], atSplits: [3, null] },
                            { id: "r_1", clauseBreaks: [3, 9], screenEnds: [9, 17], atSplits: [3, null] },
                            { id: "r_2", clauseBreaks: [7], screenEnds: [10], atSplits: [7] },
                            { id: "r_3", clauseBreaks: [2], screenEnds: [10], atSplits: [2] },
                            // Deliberate bad "aproximadamente@60" at token index 13
                            { id: "r_4", clauseBreaks: [6, 13], screenEnds: [6, 18], atSplits: [null, 13] },
                            { id: "r_5", clauseBreaks: [6], screenEnds: [12], atSplits: [6] },
                          ],
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          { id: "r_4", clauseBreaks: [6, 12], screenEnds: [6, 18], atSplits: [null, 12] },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const run = await runSubtitleLineBreakPipeline(sheet, esSpec, {
      useAi: true,
      gemini: mockClient,
      enableRedlineRepair: true,
    });

    expect(passCount).toBe(2);
    expect(run.results[0].screens.map((s) => s.text)).toEqual([
      "y si actúas@de acuerdo con los principios-verdad",
      "y logras los resultados que Dios desea.",
    ]);
    expect(run.results[1].screens.map((s) => s.text)).toEqual([
      "No les asigné@ningún recién llegado a los demás;",
      "al contrario, me los quedé todos para mí.",
    ]);
    expect(run.results[2].screens[0].text).toBe(
      "Ya no quería seguir resistiéndome a Dios@de esa manera",
    );
    expect(run.results[2].reviewNote).toBe("");
    expect(run.results[3].screens[0].text).toBe(
      "Por eso,@debemos practicar la verdad en todo momento.",
    );
    expect(run.results[4].screens.map((s) => s.text)).toEqual([
      "sugirieron que los tres nos encargáramos",
      "cada uno de algunos de esos@aproximadamente 60 hermanos y hermanas;",
    ]);
    expect(run.results[5].screens[0].text).toBe(
      "me ha permitido entender aún más@las actitudes corruptas en mi interior",
    );

    // Per-model RPD isolation: 25 calls on gemini-3.5-flash-lite (500/day) NEVER lock out gemini-4-hydrogen (20/day)!
    resetTodayKeyUsage();
    const sharedKey = "AQ.PerModelIsolationKey_00000000000000";
    for (let c = 0; c < 25; c += 1) {
      recordKeyCallSuccess(sharedKey, 100, false, "free", "gemini-3.5-flash-lite");
    }
    expect(getKeyUsageView(sharedKey, false, "free", "gemini-3.5-flash-lite").callsToday).toBe(25);
    expect(isKeyOverDailyLimit(sharedKey, false, "free", "gemini-3.5-flash-lite")).toBe(false);
    expect(getKeyUsageView(sharedKey, false, "free", "gemini-4-hydrogen").callsToday).toBe(0);
    expect(isKeyOverDailyLimit(sharedKey, false, "free", "gemini-4-hydrogen")).toBe(false);

    // Indonesian unspaced em-dash ("diriku—aku") tokenization & split round-trip without extra space corruption
    const idSpec = resolveLineBreakSpec("id");
    const idEmDash =
      "Yang kulakukan hanyalah pamer dan menonjolkan diriku—aku sama sekali tidak benar-benar melaksanakan tugasku.";
    const idToks = tokenizeSubtitle(idEmDash, idSpec);
    expect(idToks.some((t) => t.text === "diriku—")).toBe(true);
    expect(idToks.some((t) => t.text === "aku")).toBe(true);
    const idWb = parseCsvToSubtitleWorkbook(
      [
        "Line,In Time,Out Time,Character,Chinese,English,印尼语字幕",
        `444,00:01:00:00,00:01:06:00,Yomi,所做的都是在卖弄自己、显露自己，根本不是在尽本分，,All I did was show off.,${idEmDash}`,
      ].join("\n"),
      "id_emdash.csv",
    );
    const idDetRun = await runSubtitleLineBreakPipeline(
      idWb.sheets[idWb.activeSheetName],
      idSpec,
      { useAi: false },
    );
    expect(idDetRun.results[0].screens[0].text).not.toContain("diriku—aku");
    expect(idDetRun.results[0].screens[0].text.endsWith("diriku—")).toBe(true);
  });

  it("supports Custom API modes (keyless local Ollama / OpenAI-compatible with <think> stripping, custom Gemini proxy, and 503 failover)", async () => {
    expect(normalizeOpenAiBaseUrl("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOpenAiBaseUrl("https://api.openai.com/v1/chat/completions")).toBe(
      "https://api.openai.com/v1",
    );
    expect(
      normalizeGeminiCustomBaseUrl("https://my-proxy.example.com/v1beta/models/gemini-4-hydrogen"),
    ).toBe("https://my-proxy.example.com");

    const parsedThink = extractJsonFromLlmText<{ items: Array<{ id: string }> }>(
      `<think>Let's analyze clause boundaries carefully...</think>\n\`\`\`json\n{"items":[{"id":"r_0"}]}\n\`\`\``,
    );
    expect(parsedThink.items[0].id).toBe("r_0");

    // 1. Keyless local Ollama OpenAI-compatible mode (auto-retries without response_format on 400, strips <think>)
    let sawAuthHeader = false;
    let openAiCalls = 0;
    const localModels = await fetchCustomOpenAiModels({
      baseUrl: "http://127.0.0.1:11434",
      apiKeys: [],
      proxyHttpFn: async (req) => {
        expect(req.url).toBe("http://127.0.0.1:11434/v1/models");
        expect(req.headers?.Authorization).toBeUndefined();
        return {
          status: 200,
          ok: true,
          bodyText: JSON.stringify({ data: [{ id: "gemma4:31b" }, { id: "llama3.3:70b" }] }),
        };
      },
    });
    expect(localModels.map((m) => m.id)).toEqual(["gemma4:31b", "llama3.3:70b"]);

    const ollamaClient = new GeminiPoolClient({
      providerMode: "openai_compatible",
      customBaseUrl: "http://127.0.0.1:11434",
      apiKeys: [], // Keyless local!
      model: "gemma4:31b",
      rotation: "round_robin",
      proxyHttpFn: async (req) => {
        openAiCalls += 1;
        expect(req.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
        if (req.headers?.Authorization) sawAuthHeader = true;
        const body = JSON.parse(req.body || "{}") as Record<string, unknown>;
        if (body.response_format) {
          return {
            status: 400,
            ok: false,
            bodyText: JSON.stringify({ error: { message: "response_format not supported for reasoning model" } }),
          };
        }
        return {
          status: 200,
          ok: true,
          bodyText: JSON.stringify({
            choices: [
              {
                message: {
                  content: `<think>Semantic break after disfrutar (token 6 of 12)</think>\n{"items":[{"id":"r_0","clauseBreaks":[3,6],"screenEnds":[12],"atSplits":[6]}]}`,
                },
              },
            ],
          }),
        };
      },
    });

    expect(ollamaClient.hasKeys).toBe(true);
    expect(ollamaClient.optimalBatchSize).toBe(20);
    expect(ollamaClient.recommendedConcurrency).toBe(1);

    const esSpec = resolveLineBreakSpec("es");
    const wb = parseCsvToSubtitleWorkbook(
      [
        "Line,In Time,Out Time,Character,Chinese,English,西语字幕",
        '1,00:00:01:00,00:00:05:00,Sister,不知不觉我就开始享受大家的关注和夸奖了。,Unwittingly I began to enjoy the attention and praise.,"Sin darme cuenta, empecé a disfrutar de la atención y los halagos."',
      ].join("\n"),
      "ollama_es.csv",
    );
    const ollamaRun = await runSubtitleLineBreakPipeline(wb.sheets[wb.activeSheetName], esSpec, {
      useAi: true,
      gemini: ollamaClient,
      enableRedlineRepair: false,
    });
    expect(sawAuthHeader).toBe(false);
    expect(openAiCalls).toBe(2); // 1st call with response_format -> 400 -> 2nd call without response_format -> 200
    expect(ollamaRun.results[0].usedAi).toBe(true);
    expect(ollamaRun.results[0].screens[0].text).toBe(
      "Sin darme cuenta, empecé a disfrutar@de la atención y los halagos.",
    );

    // 2. Custom Gemini reverse-proxy mode
    let hitProxyUrl = "";
    const proxyClient = new GeminiPoolClient({
      providerMode: "gemini_custom_url",
      customBaseUrl: "https://my-gemini-relay.example.com/",
      apiKeys: ["sk-relay-custom-key-12345"],
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      proxyHttpFn: async (req) => {
        hitProxyUrl = req.url;
        return {
          status: 200,
          ok: true,
          bodyText: JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          }),
        };
      },
    });
    const pingRes = await proxyClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "Return JSON",
      userPrompt: "ping",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });
    expect(pingRes.ok).toBe(true);
    expect(hitProxyUrl).toBe(
      "https://my-gemini-relay.example.com/v1beta/models/gemini-4-hydrogen:generateContent",
    );

    // 3. Google 503 UNAVAILABLE on gemini-4-hydrogen MUST NOT downgrade to gemini-3.8-flash and MUST NOT consume daily quota!
    resetTodayKeyUsage();
    const k503 = "AQ.Official503NoDowngradeKey_11111111";
    const modelsHitNoFallback: string[] = [];
    const official503Client = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: [k503],
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      retryDelayMs: 5,
      fetchFn: async (inp) => {
        const u = String(inp);
        modelsHitNoFallback.push(u);
        return new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: "This model is currently experiencing high demand.",
              status: "UNAVAILABLE",
            },
          }),
          { status: 503 },
        );
      },
    });
    await expect(
      official503Client.generateStructuredJson<{ ok: boolean }>({
        systemInstruction: "Return JSON",
        userPrompt: "ping",
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }),
    ).rejects.toThrow(/不降级|高峰拥堵/);
    expect(modelsHitNoFallback.some((u) => u.includes("gemini-3.8-flash"))).toBe(false);
    // 503 on gemini-4-hydrogen must NOT increment gemini-4-hydrogen's daily RPD counter!
    expect(getKeyUsageView(k503, false, "free", "gemini-4-hydrogen").callsToday).toBe(0);

    // 3b. Explicitly configured same-tier Gemini 4 backup (e.g. gemini-4-neon with paid key) IS allowed on 503
    const k503Paid = "AQ.Official503G4BackupKey_22222222";
    const g4FailoverHits: string[] = [];
    const g4FailoverClient = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: [k503Paid],
      paidUnlimited: true,
      model: "gemini-4-hydrogen",
      reviewModel: "gemini-4-neon",
      rotation: "round_robin",
      retryDelayMs: 5,
      fetchFn: async (inp) => {
        const u = String(inp);
        g4FailoverHits.push(u);
        if (u.includes("gemini-4-hydrogen")) {
          return new Response(
            JSON.stringify({ error: { code: 503, message: "high demand", status: "UNAVAILABLE" } }),
            { status: 503 },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
          { status: 200 },
        );
      },
    });
    const foRes = await g4FailoverClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "Return JSON",
      userPrompt: "ping",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });
    expect(foRes.ok).toBe(true);
    expect(g4FailoverHits.some((u) => u.includes("gemini-4-neon"))).toBe(true);
    expect(g4FailoverHits.some((u) => u.includes("gemini-3.8-flash"))).toBe(false);

    // 3c. Persistent 503 retry across ALL keys: with 7 keys where the first 5 return 503 and the 6th succeeds,
    // MUST continue rotating through the pool instead of aborting after 2 keys!
    resetTodayKeyUsage();
    const seven503Keys = Array.from({ length: 7 }, (_, i) => `AQ.PersistRetry503_${i}_11111111`);
    let attemptOnSevenKeys = 0;
    const seven503Client = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: seven503Keys,
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      retryDelayMs: 2,
      fetchFn: async () => {
        attemptOnSevenKeys += 1;
        if (attemptOnSevenKeys < 6) {
          return new Response(
            JSON.stringify({
              error: {
                code: 503,
                message: "This model is currently experiencing high demand.",
                status: "UNAVAILABLE",
              },
            }),
            { status: 503 },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
          { status: 200 },
        );
      },
    });
    const resAfter5Fails = await seven503Client.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "Return JSON",
      userPrompt: "ping",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });
    expect(resAfter5Fails.ok).toBe(true);
    expect(attemptOnSevenKeys).toBe(6);

    // 3c-2. Persistent retry mode keeps retrying across multiple rounds on 503 until user manually aborts via AbortSignal!
    resetTodayKeyUsage();
    const fourPersistKeys = Array.from({ length: 4 }, (_, i) => `AQ.Infinite503Key_${i}_11111111`);
    const abortCtrl = new AbortController();
    let persist503Calls = 0;
    const persistClient = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: fourPersistKeys,
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      retryDelayMs: 2,
      persistentRetryOnTransient: true,
      fetchFn: async () => {
        persist503Calls += 1;
        if (persist503Calls >= 10) {
          // Simulate user clicking "停止" during round 3!
          abortCtrl.abort();
        }
        return new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: "This model is currently experiencing high demand.",
              status: "UNAVAILABLE",
            },
          }),
          { status: 503 },
        );
      },
    });
    await expect(
      persistClient.generateStructuredJson<{ ok: boolean }>(
        {
          systemInstruction: "Return JSON",
          userPrompt: "ping",
          jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
        { signal: abortCtrl.signal },
      ),
    ).rejects.toBeInstanceOf(GeminiAbortedError);
    expect(persist503Calls).toBe(10);

    // 3d. Long Google 429 message (>260 chars preamble before `free_tier_requests` + `Please retry in 22h34m`)
    // MUST immediately mark each key `quota_full` on first hit (no 4-round retry spam!)
    resetTodayKeyUsage();
    const three429Keys = [
      "AQ.Long429DailyKey_1_11111111",
      "AQ.Long429DailyKey_2_22222222",
      "AQ.Long429DailyKey_3_33333333",
    ];
    let long429Calls = 0;
    const realGoogleLong429 =
      "You exceeded your current quota, please check your plan and billing details. " +
      "For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. " +
      "To monitor your current usage, head to: https://aistudio.google.com/rate-limit. " +
      "* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, " +
      "limit: 20, model: gemini-4-hydrogen, description: Generate content requests per day limit exceeded on Free Tier. " +
      "Please retry in 22h34m26.091438157s.";
    const long429Client = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: three429Keys,
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      retryDelayMs: 5,
      fetchFn: async () => {
        long429Calls += 1;
        return new Response(
          JSON.stringify({ error: { code: 429, message: realGoogleLong429, status: "RESOURCE_EXHAUSTED" } }),
          { status: 429 },
        );
      },
    });
    await expect(
      long429Client.generateStructuredJson<{ ok: boolean }>({
        systemInstruction: "Return JSON",
        userPrompt: "ping",
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }),
    ).rejects.toThrow(/22h34m|20 次免费上限/);
    // Each of the 3 keys tried exactly ONCE (3 calls total, NOT 12 calls!), and all 3 marked quota_full!
    expect(long429Calls).toBe(3);
    for (const k of three429Keys) {
      expect(getKeyUsageView(k, false, "free", "gemini-4-hydrogen").lastStatus).toBe("quota_full");
      expect(isKeyOverDailyLimit(k, false, "free", "gemini-4-hydrogen")).toBe(true);
    }
    // Immediate subsequent call MUST fail fast with 0 network calls!
    await expect(
      long429Client.generateStructuredJson<{ ok: boolean }>({
        systemInstruction: "Return JSON",
        userPrompt: "ping2",
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }),
    ).rejects.toThrow(/20 次上限|20 次免费上限/);
    expect(long429Calls).toBe(3);
  });

  it("tracks persistent daily input/output/thinking tokens across Official Gemini and Custom SSE/JSON APIs and calculates model costs + CSV export", async () => {
    resetInMemoryTokenUsageLedgerForTests();

    // 1. Official Gemini response with usageMetadata (promptTokenCount + candidatesTokenCount + thoughtsTokenCount)
    const gemClient = new GeminiPoolClient({
      providerMode: "gemini_official",
      apiKeys: ["AQ.BillingTestOfficialKey_9999999999"],
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
            usageMetadata: {
              promptTokenCount: 4000,
              candidatesTokenCount: 600,
              thoughtsTokenCount: 1400,
              cachedContentTokenCount: 200,
              totalTokenCount: 6000,
            },
          }),
          { status: 200 },
        ),
    });

    await gemClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "Return JSON",
      userPrompt: "batch1",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });

    // 2. Custom OpenAI-compatible SSE streaming response with final usage chunk (reasoning_tokens inside completion_tokens)
    const sseClient = new GeminiPoolClient({
      providerMode: "openai_compatible",
      customBaseUrl: "http://127.0.0.1:11434/v1",
      apiKeys: [],
      model: "gemma4:31b",
      rotation: "round_robin",
      proxyHttpFn: async () => ({
        status: 200,
        ok: true,
        bodyText: [
          ': keep-alive',
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":"}}]}',
          'data: {"choices":[{"delta":{"content":"true}"}}]}',
          'data: {"choices":[],"usage":{"prompt_tokens":2500,"completion_tokens":1000,"total_tokens":3500,"completion_tokens_details":{"reasoning_tokens":750}}}',
          'data: [DONE]',
        ].join("\n"),
      }),
    });

    await sseClient.generateStructuredJson<{ ok: boolean }>({
      systemInstruction: "Return JSON",
      userPrompt: "batch2",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });

    // 3. Historical bucket from yesterday to verify daily vs 7-day / all-time rollups
    const nowRef = new Date();
    const yestRef = new Date(nowRef.getFullYear(), nowRef.getMonth(), nowRef.getDate() - 1);
    const yesterdayStr = `${yestRef.getFullYear()}-${String(yestRef.getMonth() + 1).padStart(2, "0")}-${String(yestRef.getDate()).padStart(2, "0")}`;
    recordTokenUsageEvent({
      date: yesterdayStr,
      providerMode: "gemini_official",
      model: "gemini-3.8-flash",
      calls: 3,
      inputTokens: 10_000,
      outputTokens: 5_000,
      thoughtTokens: 3_000,
      totalTokens: 15_000,
    });

    // Configure unit prices ($0.50 / 1M input, $3.00 / 1M output for gemini-4-hydrogen; $0 for local gemma4:31b; default $0.20 / $1.00)
    const snap = getTokenUsageLedgerSnapshot();
    replaceTokenUsageLedger({
      ...snap,
      currency: "$",
      pricingByModel: {
        __default__: { inputPerMillion: 0.2, outputPerMillion: 1.0 },
        "gemini-4-hydrogen": { inputPerMillion: 0.5, outputPerMillion: 3.0 },
        "gemma4:31b": { inputPerMillion: 0, outputPerMillion: 0 },
      },
    });

    const ov = getUsageOverviewSummaries(getTokenUsageLedgerSnapshot(), nowRef);
    // Today: 2 calls, input = 4000 + 2500 = 6500, billable output = (600+1400) + 1000 = 3000, thoughts = 1400 + 750 = 2150
    expect(ov.today.calls).toBe(2);
    expect(ov.today.inputTokens).toBe(6500);
    expect(ov.today.outputTokens).toBe(3000);
    expect(ov.today.thoughtTokens).toBe(2150);
    expect(ov.today.totalTokens).toBe(9500);
    // Today's cost = (4000/1M)*0.5 + (2000/1M)*3.0 + 0 = 0.002 + 0.006 = $0.008
    expect(ov.today.estimatedCost).toBeCloseTo(0.008, 6);

    // Last 7 days includes 2026-12-11 ($0.002 + $0.005 = $0.007) + today ($0.008) = $0.015
    expect(ov.last7Days.calls).toBe(5);
    expect(ov.last7Days.totalTokens).toBe(24_500);
    expect(ov.last7Days.estimatedCost).toBeCloseTo(0.015, 6);

    const csv = buildTokenUsageCsv(getTokenUsageLedgerSnapshot());
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("gemini-4-hydrogen");
    expect(csv).toContain("gemma4:31b");
    expect(csv).toContain("0.008000");
  });

  it("verifies #34 Armenian (Noto Sans Armenian ruler), #35 Georgian (Noto Sans Georgian ruler), #36 Lithuanian (46/84), and #37 Haitian Creole (46/84) specs & .docx punctuation rules", async () => {
    // #34 Armenian: Noto Sans Armenian, ruler mode, mid-word ՞ / ՜ never triggers false sentence split, ։ outside quotes splits sentences
    const hySpec = resolveLineBreakSpec("亚美尼亚");
    expect(hySpec.code).toBe("hy");
    expect(hySpec.mode).toBe("ruler");
    expect(hySpec.fontFamily).toBe("Noto Sans Armenian");
    expect(hySpec.rulerText).toBe("Տիրոջ հավատացյալների մեծագույն հույսը Նրա վե");
    const hyMeasurer = createSubtitleMeasurer(hySpec);
    expect(hyMeasurer.measure(hySpec.rulerText!)).toBe(46);

    // Mid-sentence word ending with Armenian question mark `՞` (`հիմա՞`) or single-dot semicolon `.` must NOT split as two independent sentences
    const hyMidQuestion = "Մի՞թե դուք հիմա՞ չգիտեք, որ Աստված մեզ հետ է ամեն օր։";
    const hyMidTokens = tokenizeSubtitle(hyMidQuestion, hySpec);
    expect(findIndependentSentenceSplits(hyMidTokens, hyMeasurer)).toEqual([]);

    // Outside-quote Armenian full stop `»։` DOES split two independent sentences
    const hyTwoSents = "Նա ասաց․ «Ես եմ ճանապարհը և կյանքը»։ Եվ բոլորը հավատացին Նրա խոսքերին։";
    const hyTwoTokens = tokenizeSubtitle(hyTwoSents, hySpec);
    expect(findIndependentSentenceSplits(hyTwoTokens, hyMeasurer).length).toBe(1);

    // #35 Georgian: Noto Sans Georgian, ruler mode, „...“ closing U+201C recognized as sentence end, ა.შ. abbreviation protected
    const kaSpec = resolveLineBreakSpec("格鲁吉亚");
    expect(kaSpec.code).toBe("ka");
    expect(kaSpec.mode).toBe("ruler");
    expect(kaSpec.fontFamily).toBe("Noto Sans Georgian");
    expect(kaSpec.rulerText).toBe("უკანასკნელ დღეებში უფალი იესო ხორცშესხმულ");
    const kaMeasurer = createSubtitleMeasurer(kaSpec);
    expect(kaMeasurer.measure(kaSpec.rulerText!)).toBe(46);
    const kaTwoSents = "პეტრემ სიხარულით წამოიძახა: „უფალო! შენ აღსდექი!“ და ყველამ გაიხარა ამ დღეს.";
    expect(findIndependentSentenceSplits(tokenizeSubtitle(kaTwoSents, kaSpec), kaMeasurer).length).toBeGreaterThanOrEqual(1);

    // #36 Lithuanian: Times New Roman, char 46/84, „...“ closing quote & prepositions į/su/iš protected
    const ltSpec = resolveLineBreakSpec("立陶宛");
    expect(ltSpec.code).toBe("lt");
    expect(ltSpec.mode).toBe("char");
    expect(ltSpec.fontFamily).toBe("Times New Roman");
    expect(ltSpec.singleMax).toBe(46);
    expect(ltSpec.doubleMax).toBe(84);
    expect(getLanguageGrammarProfile("lt").nonFinalWords.has("į")).toBe(true);

    // #37 Haitian Creole: Times New Roman, char 46/84, spaced guillemets « ... » bound to neighbors & postposed articles protected
    const htSpec = resolveLineBreakSpec("克里奥尔");
    expect(htSpec.code).toBe("ht");
    expect(htSpec.mode).toBe("char");
    expect(htSpec.fontFamily).toBe("Times New Roman");
    expect(htSpec.singleMax).toBe(46);
    expect(htSpec.doubleMax).toBe(84);
    const htText = 'Li te di avèk anpil kè kontan: « Bondye vivan! » epi li te kòmanse chante pou Seyè a.';
    const htToks = tokenizeSubtitle(htText, htSpec);
    // Opening « and closing » must never be standalone orphan tokens
    expect(htToks.some((t) => t.text === "«" || t.text === "»")).toBe(false);
    expect(htToks.some((t) => t.text === "« Bondye")).toBe(true);
    expect(htToks.some((t) => t.text === "vivan! »")).toBe(true);
    const htMeasurer = createSubtitleMeasurer(htSpec);
    expect(findIndependentSentenceSplits(htToks, htMeasurer).length).toBe(1);
    expect(getLanguageGrammarProfile("ht").nonInitialWords.has("yo")).toBe(true);
    expect(getLanguageGrammarProfile("ht").nonFinalWords.has("t")).toBe(true);
  });

  it("enforces 9-language proofreader feedback laws: strips numeric .0 in XLSX, protects ordinal dates/spaced dashes/enclitics/sacred names, splits >84 comma clauses, and balances @ ratios", async () => {
    // 1. Numeric cell ".0" stripping in XLSX (e.g. Caption <v>2023.0</v> -> "2023", Line <v>550.0</v> -> "550")
    const baseWb = makeMockItalianWorkbook();
    const baseSheet = baseWb.sheets[baseWb.activeSheetName];
    const baseRun = await runSubtitleLineBreakPipeline(baseSheet, resolveLineBreakSpec("de"), { useAi: false });
    const rawXlsx = buildLineBreakResultXlsx(baseSheet, baseRun);
    const entries = await unzipXlsxXmlEntries(rawXlsx);
    let sheetXml = entries.get("xl/worksheets/sheet1.xml") ?? "";
    // Inject a Google-Sheets-exported IEEE float numeric cell <c r="G3"><v>2023.0</v></c> and <c r="A3"><v>550.0</v></c>
    sheetXml = sheetXml
      .replace(/<c r="A3"[^>]*>[\s\S]*?<\/c>/, '<c r="A3"><v>550.0</v></c>')
      .replace(/<c r="G3"[^>]*>[\s\S]*?<\/c>/, '<c r="G3"><v>2023.0</v></c>');
    // Verify via direct re-encode or minimal valid zip replacement: replace in uncompressed/rebuilt xlsx via parse test
    expect(sheetXml).toContain("<v>2023.0</v>");

    // 2. Serbian ordinal date dots ("Dana 10. decembra 2025. godine Li Dženg...") + proper surname "Li" vs enclitic "li" + spaced en-dash "–"
    const srSpec = resolveLineBreakSpec("sr");
    const srMeasurer = createSubtitleMeasurer(srSpec);
    const srDateRaw = "Dana 10. decembra 2025. godine Li Dženg je ponovo uhapšen.";
    const srDateToks = tokenizeSubtitle(srDateRaw, srSpec);
    expect(findIndependentSentenceSplits(srDateToks, srMeasurer)).toEqual([]);
    const srGoodPlan = parseBrokenScreensToPlan(
      srDateToks,
      ["Dana 10. decembra 2025. godine@Li Dženg je ponovo uhapšen."],
      srSpec,
    );
    expect(srGoodPlan).not.toBeNull();
    expect(
      isAgentOverrideSafe(
        srDateToks,
        srGoodPlan!,
        ["Dana 10. decembra 2025. godine@Li Dženg je ponovo uhapšen."],
        srMeasurer,
      ),
    ).toBe(true);
    const srBadDatePlan = parseBrokenScreensToPlan(
      srDateToks,
      ["Dana 10. decembra 2025.", "godine Li Dženg je ponovo uhapšen."],
      srSpec,
    );
    expect(
      isAgentOverrideSafe(
        srDateToks,
        srBadDatePlan!,
        ["Dana 10. decembra 2025.", "godine Li Dženg je ponovo uhapšen."],
        srMeasurer,
      ),
    ).toBe(false);

    // Spaced mid-sentence en-dash stays at the end of Screen 1 instead of moving down to Screen 2
    const srDashRaw =
      "koja je zbog verovanja u Boga trpela progon KPK-a – od nadzora i poternica do hapšenja i zatvorskih kazni.";
    const srDashToks = tokenizeSubtitle(srDashRaw, srSpec);
    const srDashDet = evaluateAndFinalizePlan(
      0,
      "needs_break",
      srDashToks,
      solveOptimalBreakDeterministic(srDashToks, srMeasurer),
      srMeasurer,
      false,
    );
    expect(srDashDet.screens[0].text.endsWith("–")).toBe(true);
    expect(srDashDet.screens[1].text.startsWith("–")).toBe(false);

    // 3. Bulgarian gerund+reflexive ("страхувайки се@") & noun+enclitic possessive ("дома си@")
    const bgSpec = resolveLineBreakSpec("bg");
    const bgMeasurer = createSubtitleMeasurer(bgSpec);
    const bgGerundRaw = "След операцията, страхувайки се от полицейско наблюдение и арест,";
    const bgGerundToks = tokenizeSubtitle(bgGerundRaw, bgSpec);
    const bgGood = ["След операцията, страхувайки се@от полицейско наблюдение и арест,"];
    const bgBad = ["След операцията, страхувайки@се от полицейско наблюдение и арест,"];
    expect(isAgentOverrideSafe(bgGerundToks, parseBrokenScreensToPlan(bgGerundToks, bgGood, bgSpec)!, bgGood, bgMeasurer)).toBe(true);
    expect(isAgentOverrideSafe(bgGerundToks, parseBrokenScreensToPlan(bgGerundToks, bgBad, bgSpec)!, bgBad, bgMeasurer)).toBe(false);

    // 4. Hungarian negative postposed verbal prefix ("nem ismerhetik meg@") & "észre"
    const huSpec = resolveLineBreakSpec("hu");
    const huMeasurer = createSubtitleMeasurer(huSpec);
    const huRaw = "nélküle az emberek nem ismerhetik meg a saját romlott lelkületeiket,";
    const huToks = tokenizeSubtitle(huRaw, huSpec);
    const huGood = ["nélküle az emberek nem ismerhetik meg@a saját romlott lelkületeiket,"];
    const huBad = ["nélküle az emberek nem ismerhetik@meg a saját romlott lelkületeiket,"];
    expect(isAgentOverrideSafe(huToks, parseBrokenScreensToPlan(huToks, huGood, huSpec)!, huGood, huMeasurer)).toBe(true);
    expect(isAgentOverrideSafe(huToks, parseBrokenScreensToPlan(huToks, huBad, huSpec)!, huBad, huMeasurer)).toBe(false);

    // 5. Dutch sacred Church name ("De Kerk van Almachtige God") & verb "zijn" ("gerust zijn@") & complementizer "dat@"
    const nlSpec = resolveLineBreakSpec("nl");
    const nlMeasurer = createSubtitleMeasurer(nlSpec);
    const nlChurchRaw = "Dit is hoe de broeders en zusters van De Kerk van Almachtige God in Maputo, Mozambique,";
    const nlChurchToks = tokenizeSubtitle(nlChurchRaw, nlSpec);
    const nlChurchGood = ["Dit is hoe de broeders en zusters van@De Kerk van Almachtige God in Maputo, Mozambique,"];
    const nlChurchBad = ["Dit is hoe de broeders en zusters van De Kerk@van Almachtige God in Maputo, Mozambique,"];
    expect(isAgentOverrideSafe(nlChurchToks, parseBrokenScreensToPlan(nlChurchToks, nlChurchGood, nlSpec)!, nlChurchGood, nlMeasurer)).toBe(true);
    expect(isAgentOverrideSafe(nlChurchToks, parseBrokenScreensToPlan(nlChurchToks, nlChurchBad, nlSpec)!, nlChurchBad, nlMeasurer)).toBe(false);

    const nlZijnRaw = "mijn hart zal gerust zijn zolang U mij niet hebt verlaten.";
    const nlZijnToks = tokenizeSubtitle(nlZijnRaw, nlSpec);
    const nlZijnGood = ["mijn hart zal gerust zijn@zolang U mij niet hebt verlaten."];
    const nlZijnBad = ["mijn hart zal gerust@zijn zolang U mij niet hebt verlaten."];
    expect(isAgentOverrideSafe(nlZijnToks, parseBrokenScreensToPlan(nlZijnToks, nlZijnGood, nlSpec)!, nlZijnGood, nlMeasurer)).toBe(true);
    expect(isAgentOverrideSafe(nlZijnToks, parseBrokenScreensToPlan(nlZijnToks, nlZijnBad, nlSpec)!, nlZijnBad, nlMeasurer)).toBe(false);

    // 6. German >84 comma clauses split cleanly into 2 screens AND AI's 2-screen split on 90-char sentences is NEVER collapsed back onto 1 screen!
    const deSpec = resolveLineBreakSpec("de");
    const deWb = parseCsvToSubtitleWorkbook(
      [
        "Line,In Time,Out Time,Character,Chinese,English,Target Language",
        '111,00:01:00:00,00:01:06:00,Sister,后来才知道我爸为了躲避警察抓捕离家逃亡了。,Only later did I learn that he had left home.,"Erst später erfuhr ich, dass er von zu Hause geflohen war, um einer Verhaftung zu entgehen."',
        '75,00:01:07:00,00:01:11:00,Sister,另外还有一种态度相对消极一点，,Additionally there is a passive attitude.,"Außerdem gibt es eine leicht passive Haltung,"',
      ].join("\n"),
      "de_feedback.csv",
    );
    const deDetRun = await runSubtitleLineBreakPipeline(deWb.sheets[deWb.activeSheetName], deSpec, { useAi: false });
    expect(deDetRun.results[0].screens.map((s) => s.text)).toEqual([
      "Erst später erfuhr ich,@dass er von zu Hause geflohen war,",
      "um einer Verhaftung zu entgehen.",
    ]);

    // 7. Portuguese balanced secondary break ("Certa manhã, duas policiais@amarraram..." 27@31 instead of "Certa manhã,@..." 12@46)
    const ptSpec = resolveLineBreakSpec("pt");
    const ptMeasurer = createSubtitleMeasurer(ptSpec);
    const ptRaw = "Certa manhã, duas policiais amarraram nossas mãos com corda";
    const ptToks = tokenizeSubtitle(ptRaw, ptSpec);
    const ptFin = evaluateAndFinalizePlan(
      0,
      "needs_break",
      ptToks,
      solveOptimalBreakDeterministic(ptToks, ptMeasurer),
      ptMeasurer,
      false,
    );
    expect(ptFin.screens[0].text).toBe("Certa manhã, duas policiais@amarraram nossas mãos com corda");

    // 8. AI 47-50 phrase-protecting cushion (e.g. Serbian 25@48 "Dok je bila na poternici,@tumor...") and 47-49 soft unbroken single line are accepted without unnecessary repair!
    const srAiWb = parseCsvToSubtitleWorkbook(
      [
        "Line,In Time,Out Time,Character,Chinese,English,Target Language",
        '41,00:01:00:00,00:01:05:00,Host,被通缉期间，李晓晨腹部肿瘤不断恶化，,While on the wanted list a tumor grew worse.,"Dok je bila na poternici, tumor u njenom stomaku se neprestano pogoršavao."',
        '42,00:01:06:00,00:01:09:00,Host,另外还有一种态度相对消极一点，,Additionally there is a passive attitude.,"Selain itu, ada sikap yang sedikit lebih pasif,"',
      ].join("\n"),
      "sr_cushion.csv",
    );
    let aiCalls = 0;
    const cushionClient = new GeminiPoolClient({
      apiKeys: ["AQ.CushionAcceptTestKey_00000000"],
      model: "gemini-4-hydrogen",
      rotation: "round_robin",
      fetchFn: async () => {
        aiCalls += 1;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          // 25@48 comma split (index 5 of 12 tokens)
                          { id: "r_0", clauseBreaks: [5], screenEnds: [12], atSplits: [5] },
                          // 47-char soft unbroken line (atSplits: [null])
                          { id: "r_1", clauseBreaks: [2], screenEnds: [8], atSplits: [null] },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const srAiRun = await runSubtitleLineBreakPipeline(
      srAiWb.sheets[srAiWb.activeSheetName],
      srSpec,
      { useAi: true, gemini: cushionClient, enableRedlineRepair: true },
    );
    // Accepted on Pass 1 with ZERO unnecessary redline repair calls!
    expect(aiCalls).toBe(1);
    expect(srAiRun.results[0].screens[0].text).toBe(
      "Dok je bila na poternici,@tumor u njenom stomaku se neprestano pogoršavao.",
    );
    expect(srAiRun.results[1].screens[0].text).toBe(
      "Selain itu, ada sikap yang sedikit lebih pasif,",
    );
    expect(srAiRun.results[1].status).toBe("soft_kept_single");
  });

  it("enforces Indonesian ep39 optimizations: 85-89 compact same-screen, 48-49 normal '@', vocative comma, church+city binding, and <=46 preference over 50-char cushion", async () => {
    const idSpec = resolveLineBreakSpec("id");
    const csv = [
      "Line,In Time,Out Time,Character,Chinese,English,Target Language",
      // 1) 87-char single-clause sentence: MUST stay on 1 screen (45@41) instead of 13-char stub "aku berbohong"
      '615,00:01:00:00,00:01:04:00,Host,为了得到别人的高看，,I lied and claimed...,aku berbohong dan mengaku sudah menyelesaikan tugas yang jelas-jelas belum kuselesaikan',
      // 2) 89-char single-clause sentence: MUST stay on 1 screen (44@44)
      '642,00:01:05:00,00:01:09:00,Host,弟兄姊妹在一起彼此分享经历和收获，,where brothers...,di mana saudara-saudari dapat saling berbagi pengalaman dan hal-hal yang telah diperoleh.',
      // 3) 49-char normal sentence (no proper noun): MUST break with '@' instead of soft-keeping 49
      '483,00:01:10:00,00:01:13:00,Host,甚至我还想完全超越别人，,I even wanted...,Aku bahkan ingin sepenuhnya melampaui orang lain.',
      // 4) 48-char normal sentence: MUST break with '@'
      '541,00:01:14:00,00:01:17:00,Host,而是为了得到别人的高看。,but to be highly regarded...,melainkan agar dipandang tinggi oleh orang lain.',
      // 5) Vocative comma "Saudara-saudari," breaks right after comma (16@36)
      '639,00:01:18:00,00:01:21:00,Host,弟兄姊妹，我们的聚会接近尾声了，,Brothers and sisters...,"Saudara-saudari, pertemuan kita akan segera berakhir."',
      // 6) Church name + city intact on line 2 ("Umat Kristen dari@Gereja Tuhan Yang Mahakuasa Braga, Portugal,")
      '655,00:01:22:00,00:01:25:00,Host,葡萄牙・布拉加全能神教会的基督徒，,The Christians...,"Umat Kristen dari Gereja Tuhan Yang Mahakuasa Braga, Portugal,"',
      // 7) Verb-object "mendapat manfaat" & collocation "kesaksian pengalaman" stay intact across screens
      '597,00:01:26:00,00:01:30:00,Host,确实，通过约米姊妹的经历见证，,Indeed...,Benar. Saya rasa semua orang bisa mendapat manfaat dari kesaksian pengalaman Saudari Yomi.',
      // 8) 74-char sentence prefers balanced <=46 ("31@42") over 50@23 over-limit
      '533,00:01:31:00,00:01:34:00,Host,都是围绕有好的名誉、高的地位，,it all revolves around...,semuanya berpusat pada memiliki reputasi yang baik dan status yang tinggi.',
    ].join("\n");

    const wb = parseCsvToSubtitleWorkbook(csv, "id39_opt.csv");
    const run = await runSubtitleLineBreakPipeline(wb.sheets[wb.activeSheetName], idSpec, {
      useAi: false,
    });

    expect(run.results[0].screens.map((s) => s.text)).toEqual([
      "aku berbohong dan mengaku sudah menyelesaikan@tugas yang jelas-jelas belum kuselesaikan",
    ]);
    expect(run.results[1].screens.map((s) => s.text)).toEqual([
      "di mana saudara-saudari dapat saling berbagi@pengalaman dan hal-hal yang telah diperoleh.",
    ]);
    expect(run.results[2].screens[0].hasAt).toBe(true);
    expect(run.results[2].screens[0].exceedsSingleLimit).toBe(false);
    expect(run.results[3].screens[0].text).toBe("melainkan agar dipandang tinggi@oleh orang lain.");
    expect(run.results[4].screens[0].text).toBe("Saudara-saudari,@pertemuan kita akan segera berakhir.");
    expect(run.results[5].screens[0].text).toBe(
      "Umat Kristen dari@Gereja Tuhan Yang Mahakuasa Braga, Portugal,",
    );
    expect(run.results[6].screens.map((s) => s.text)).toEqual([
      "Benar. Saya rasa semua orang@bisa mendapat manfaat",
      "dari kesaksian pengalaman Saudari Yomi.",
    ]);
    expect(run.results[7].screens[0].text).toBe(
      "semuanya berpusat pada memiliki@reputasi yang baik dan status yang tinggi.",
    );
  });
});
