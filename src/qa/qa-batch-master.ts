import { GoogleSheetsClient, type TokenProvider } from "../google/sheets-client";
import { parseGoogleResourceUrl } from "../google/url-parser";
import { detectLanguageSpecFromText, getActiveLineBreakSpecs } from "../linebreak/presets";
import { parseXlsxFirstSheetRawRows } from "../linebreak/xlsx-reader";
import type { QaBatchItem } from "./types";

function extractGoogleSheetUrl(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  const m = /https?:\/\/docs\.google\.com\/spreadsheets\/d\/[a-zA-Z0-9_-]+[^\s"']*/i.exec(s);
  if (m) return m[0];
  const parsed = parseGoogleResourceUrl(s, "sheet");
  return parsed && parsed.kind === "sheet" ? s : "";
}

/**
 * Parses a production supply master sheet (`新闻报道-供稿`) where:
 * - Column D (`可以录音的稿子`) links to the original pre-linebreak script
 * - Column J (`剪辑推字幕用的稿子`) links to the line-broken subtitle script
 * Also supports compact 2-column or 3-column master sheets cleanly.
 */
export async function loadQaBatchItemsFromGoogleMaster(
  masterUrl: string,
  getAccessToken: TokenProvider,
  fetchFn?: typeof fetch,
): Promise<{ title: string; sheetName: string; items: QaBatchItem[] }> {
  const parsed = parseGoogleResourceUrl(masterUrl, "sheet");
  if (!parsed || parsed.kind !== "sheet") {
    throw new Error("请输入有效的供稿总表 Google 表格链接");
  }

  const client = new GoogleSheetsClient(getAccessToken, fetchFn);
  const { title: sheetName, grid } = await client.fetchRichGrid(parsed.id, parsed.gid);
  const meta = await client.getSpreadsheetMeta(parsed.id);

  const items = extractQaBatchItemsFromRichGrid(
    grid.map((row) => row.map((cell) => ({ text: cell.text, url: cell.url }))),
    sheetName,
  );

  return { title: meta.title || sheetName, sheetName, items };
}

export async function loadQaBatchItemsFromLocalXlsx(
  bytes: Uint8Array,
  fileName: string,
): Promise<{ title: string; sheetName: string; items: QaBatchItem[] }> {
  const rawGrid = await parseXlsxFirstSheetRawRows(bytes);
  const items = extractQaBatchItemsFromRichGrid(
    rawGrid.map((row) =>
      row.map((val) => ({
        text: val,
        url: extractGoogleSheetUrl(val) || undefined,
      })),
    ),
    fileName,
  );
  return { title: fileName, sheetName: fileName, items };
}

export function extractQaBatchItemsFromRichGrid(
  grid: Array<Array<{ text: string; url?: string }>>,
  contextHint = "",
): QaBatchItem[] {
  if (grid.length === 0) return [];

  // Locate header row (usually row 1 or row 2)
  let headerRowIdx = 0;
  let origCol = -1;
  let subCol = -1;
  let nameCol = -1;
  let catCol = -1;

  for (let r = 0; r < Math.min(5, grid.length); r += 1) {
    const row = grid[r];
    let foundOrig = -1;
    let foundSub = -1;
    let foundName = -1;
    let foundCat = -1;
    row.forEach((cell, cIdx) => {
      const h = (cell.text || "").trim();
      if (/可以录音的稿子|原定稿|原稿|断行前/i.test(h)) foundOrig = cIdx;
      else if (/剪辑推字幕|断行稿|字幕稿|待检/i.test(h)) foundSub = cIdx;
      else if (/^(?:名字|名称|期号|标题|稿件)$/i.test(h)) foundName = cIdx;
      else if (/^(?:类别|分类|栏目)$/i.test(h)) foundCat = cIdx;
    });
    if (foundSub >= 0 || foundOrig >= 0) {
      headerRowIdx = r;
      origCol = foundOrig;
      subCol = foundSub;
      nameCol = foundName;
      catCol = foundCat;
      break;
    }
  }

  const defaultLang =
    detectLanguageSpecFromText(contextHint) ?? getActiveLineBreakSpecs()[0];
  const items: QaBatchItem[] = [];

  for (let r = headerRowIdx + 1; r < grid.length; r += 1) {
    const row = grid[r];
    if (!row || row.length === 0) continue;

    let origUrl = "";
    let subUrl = "";

    if (subCol >= 0) {
      const c = row[subCol];
      subUrl = extractGoogleSheetUrl(c?.url || c?.text || "");
    }
    if (origCol >= 0) {
      const c = row[origCol];
      origUrl = extractGoogleSheetUrl(c?.url || c?.text || "");
    }

    // Fallback for generic master tables without explicit D/J headers: pick first sheet URL as subtitleUrl
    if (!subUrl && subCol < 0) {
      const urlsInRow = row
        .map((c) => extractGoogleSheetUrl(c?.url || c?.text || ""))
        .filter(Boolean);
      if (urlsInRow.length >= 2) {
        origUrl = urlsInRow[0];
        subUrl = urlsInRow[1];
      } else if (urlsInRow.length === 1) {
        subUrl = urlsInRow[0];
      }
    }

    if (!subUrl) continue;

    const rawName = nameCol >= 0 ? (row[nameCol]?.text ?? "").trim() : "";
    const rawCat = catCol >= 0 ? (row[catCol]?.text ?? "").trim() : "";
    const subCellLabel = subCol >= 0 ? (row[subCol]?.text ?? "").trim() : "";
    const label =
      subCellLabel && !/^https?:\/\//i.test(subCellLabel)
        ? subCellLabel
        : [rawCat, rawName].filter(Boolean).join(" · ") || `第 ${r + 1} 行稿件`;

    const detected =
      detectLanguageSpecFromText(label) ??
      detectLanguageSpecFromText(contextHint);

    items.push({
      id: `qa_batch_${r + 1}_${items.length}`,
      masterExcelRow: r + 1,
      label,
      category: rawCat,
      langCode: (detected ?? defaultLang).code,
      langDetected: Boolean(detected),
      originalUrl: origUrl,
      subtitleUrl: subUrl,
      status: "queued",
      errorCount: 0,
      warnCount: 0,
      fixableCount: 0,
    });
  }

  return items;
}
