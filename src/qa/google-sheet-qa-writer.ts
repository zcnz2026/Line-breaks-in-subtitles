import type { TokenProvider } from "../google/sheets-client";
import { parseGoogleResourceUrl } from "../google/url-parser";
import type { ImportedSubtitleSheet } from "../linebreak/types";
import { colIndexToLetters } from "../linebreak/xlsx-writer";
import { buildQaAppliedPlan } from "./fix-plan";
import type { QaRunReport } from "./types";

function quoteSheetRange(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

async function authedSheetsJson<T>(
  token: string,
  url: string,
  init?: RequestInit,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<T> {
  const resp = await fetchFn(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new Error(`Google Sheets API 请求失败 (HTTP ${resp.status}): ${detail.slice(0, 180)}`);
  }
  return (await resp.json()) as T;
}

export interface WriteQaGoogleSheetResult {
  spreadsheetId: string;
  sheetId: number;
  sheetTitle: string;
  sheetUrl: string;
  appliedFixCount: number;
  deletedEmptyRows: number;
}

/**
 * Clones the original Google Sheet tab into a brand-new replica tab `<原表名>_已检查`
 * (via `:copyTo`, preserving 100% of original fonts, fills, borders, widths, hidden cols,
 * frozen rows & conditional formatting), then:
 * 1. Inserts optional GoogleTranslate back-translation and/or 1-to-1 Pinyin column left of Target Col.
 * 2. Applies all accepted safe fixes (text cleanups, formula->value, green fills, #CC0000+bold/black regular).
 * 3. Appends visible right-side "检查状态" and "检查备注与建议" columns (single-line, zero newlines).
 * 4. Deletes accepted completely-empty rows bottom-to-top without ever renumbering `Line` IDs.
 */
export async function writeQaResultToGoogleSheet(
  outputUrl: string,
  sheet: ImportedSubtitleSheet,
  report: QaRunReport,
  getAccessToken: TokenProvider,
  overwriteExisting = true,
  fetchFn?: typeof fetch,
): Promise<WriteQaGoogleSheetResult> {
  const trimmedOut = (outputUrl || "").trim();
  let destId = "";
  if (trimmedOut) {
    const parsed = parseGoogleResourceUrl(trimmedOut, "sheet");
    if (!parsed || parsed.kind !== "sheet") {
      throw new Error("请填写有效的输出 Google 表格链接");
    }
    destId = parsed.id;
  } else if (sheet.sourceSpreadsheetId) {
    destId = sheet.sourceSpreadsheetId;
  } else {
    throw new Error("当前稿件来自本地文件，请填写目标 Google 表格链接或使用「导出已检查 .xlsx」");
  }

  const token = await getAccessToken();
  const plan = buildQaAppliedPlan(sheet, report);

  const destMeta = await authedSheetsJson<{
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { columnCount?: number };
      };
    }>;
  }>(
    token,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(destId)}?fields=sheets.properties(sheetId,title,gridProperties.columnCount)`,
    undefined,
    fetchFn,
  );

  const existingSheets = (destMeta.sheets ?? []).map((s) => ({
    sheetId: s.properties?.sheetId ?? 0,
    title: s.properties?.title ?? "",
    columnCount: s.properties?.gridProperties?.columnCount ?? 15,
  }));

  const isSameDoc = sheet.sourceSpreadsheetId === destId;
  const baseTitle = `${sheet.sheetName}_已检查`.slice(0, 95);
  let finalTitle = baseTitle;
  const colliding = existingSheets.find(
    (s) => s.title === finalTitle && (!isSameDoc || s.sheetId !== sheet.sourceSheetId),
  );
  if (colliding && !overwriteExisting) {
    const stamp = new Date().toISOString().slice(11, 16).replace(":", "");
    finalTitle = `${baseTitle.slice(0, 88)}_${stamp}`;
  }

  // Step 1: Clone template via :copyTo when source is a Google Sheet
  if (!sheet.sourceSpreadsheetId || sheet.sourceSheetId === undefined) {
    throw new Error("新建副本子表需要原稿来自 Google 表格；本地导入稿件请先使用「导出已检查 .xlsx」");
  }

  const copied = await authedSheetsJson<{
    sheetId: number;
    gridProperties?: { columnCount?: number };
  }>(
    token,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.sourceSpreadsheetId)}/sheets/${sheet.sourceSheetId}:copyTo`,
    {
      method: "POST",
      body: JSON.stringify({ destinationSpreadsheetId: destId }),
    },
    fetchFn,
  );

  const destSheetId = copied.sheetId;
  const origColCount =
    copied.gridProperties?.columnCount ??
    existingSheets.find((s) => s.sheetId === sheet.sourceSheetId)?.columnCount ??
    Math.max(sheet.colWidths.length, 14);

  const hasBackTrans = report.assist.insertBackTranslateCol;
  const hasPinyin = Object.keys(report.assist.pinyinByRow).length > 0;
  const hasAudioPinyin =
    sheet.columnMap.audioCol !== undefined &&
    sheet.columnMap.audioCol >= 0 &&
    Boolean(report.assist.audioPinyinByRow && Object.keys(report.assist.audioPinyinByRow).length > 0);

  const leftInsertedCols = (hasBackTrans ? 1 : 0) + (hasPinyin ? 1 : 0);
  let targetColAfter = sheet.columnMap.targetCol;
  let backTransColIdx = -1;
  let pinyinColIdx = -1;
  let audioPinyinColIdx = -1;

  const batchReqs: Record<string, unknown>[] = [];
  if (colliding && overwriteExisting) {
    batchReqs.push({ deleteSheet: { sheetId: colliding.sheetId } });
  }
  batchReqs.push({
    updateSheetProperties: {
      properties: { sheetId: destSheetId, title: finalTitle },
      fields: "title",
    },
  });

  // Insert left assist columns right before Target Language (order: [BackTrans] [Pinyin] [Target])
  let curCols = origColCount;
  if (leftInsertedCols > 0) {
    batchReqs.push({
      insertDimension: {
        range: {
          sheetId: destSheetId,
          dimension: "COLUMNS",
          startIndex: sheet.columnMap.targetCol,
          endIndex: sheet.columnMap.targetCol + leftInsertedCols,
        },
        inheritFromBefore: false,
      },
    });
    if (hasBackTrans && hasPinyin) {
      backTransColIdx = sheet.columnMap.targetCol;
      pinyinColIdx = sheet.columnMap.targetCol + 1;
    } else if (hasBackTrans) {
      backTransColIdx = sheet.columnMap.targetCol;
    } else if (hasPinyin) {
      pinyinColIdx = sheet.columnMap.targetCol;
    }
    targetColAfter = sheet.columnMap.targetCol + leftInsertedCols;
    curCols += leftInsertedCols;
  }

  // Optional audio pinyin column inserted immediately left of audioCol
  if (hasAudioPinyin && sheet.columnMap.audioCol !== undefined) {
    const rawAudioCol =
      sheet.columnMap.audioCol >= sheet.columnMap.targetCol
        ? sheet.columnMap.audioCol + leftInsertedCols
        : sheet.columnMap.audioCol;
    batchReqs.push({
      insertDimension: {
        range: {
          sheetId: destSheetId,
          dimension: "COLUMNS",
          startIndex: rawAudioCol,
          endIndex: rawAudioCol + 1,
        },
        inheritFromBefore: false,
      },
    });
    audioPinyinColIdx = rawAudioCol;
    if (rawAudioCol <= targetColAfter) targetColAfter += 1;
    if (backTransColIdx >= 0 && rawAudioCol <= backTransColIdx) backTransColIdx += 1;
    if (pinyinColIdx >= 0 && rawAudioCol <= pinyinColIdx) pinyinColIdx += 1;
    curCols += 1;
  }

  // Append 2 visible QA columns at the far right
  const statusColIdx = curCols;
  const noteColIdx = curCols + 1;
  batchReqs.push(
    {
      appendDimension: {
        sheetId: destSheetId,
        dimension: "COLUMNS",
        length: 2,
      },
    },
    {
      updateDimensionProperties: {
        range: {
          sheetId: destSheetId,
          dimension: "COLUMNS",
          startIndex: statusColIdx,
          endIndex: statusColIdx + 1,
        },
        properties: { pixelSize: 118, hiddenByUser: false },
        fields: "pixelSize,hiddenByUser",
      },
    },
    {
      updateDimensionProperties: {
        range: {
          sheetId: destSheetId,
          dimension: "COLUMNS",
          startIndex: noteColIdx,
          endIndex: noteColIdx + 1,
        },
        properties: { pixelSize: 360, hiddenByUser: false },
        fields: "pixelSize,hiddenByUser",
      },
    },
  );

  const mainHeaderZeroIdx = Math.max(0, sheet.headerRows.length - 1);
  // Style QA header cells
  batchReqs.push({
    repeatCell: {
      range: {
        sheetId: destSheetId,
        startRowIndex: mainHeaderZeroIdx,
        endRowIndex: mainHeaderZeroIdx + 1,
        startColumnIndex: statusColIdx,
        endColumnIndex: noteColIdx + 1,
      },
      cell: {
        userEnteredFormat: {
          backgroundColor: { red: 0.91, green: 0.94, blue: 0.99 },
          horizontalAlignment: "CENTER",
          verticalAlignment: "MIDDLE",
          textFormat: { bold: true },
        },
      },
      fields: "userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,textFormat.bold)",
    },
  });

  // Apply cell style fixes BEFORE deleting empty rows so excelRowNumber indices stay exact
  for (const ar of report.analyzedRows) {
    const patch = plan.patchesByRow.get(ar.rowIndex);
    if (!patch || patch.deleteRow) continue;
    const rowZero = ar.excelRowNumber - 1;

    if (patch.rowFillAction === "set_green") {
      batchReqs.push({
        repeatCell: {
          range: {
            sheetId: destSheetId,
            startRowIndex: rowZero,
            endRowIndex: rowZero + 1,
            startColumnIndex: Math.max(0, sheet.columnMap.inTimeCol >= 0 ? sheet.columnMap.inTimeCol : 1),
            endColumnIndex: targetColAfter + 1,
          },
          cell: {
            userEnteredFormat: { backgroundColor: { red: 0, green: 1, blue: 0 } },
          },
          fields: "userEnteredFormat.backgroundColor",
        },
      });
    } else if (patch.rowFillAction === "clear_green") {
      batchReqs.push({
        repeatCell: {
          range: {
            sheetId: destSheetId,
            startRowIndex: rowZero,
            endRowIndex: rowZero + 1,
            startColumnIndex: 0,
            endColumnIndex: curCols,
          },
          cell: {
            userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 } },
          },
          fields: "userEnteredFormat.backgroundColor",
        },
      });
    }

    if (patch.targetFontAction === "set_god_red_bold") {
      batchReqs.push({
        repeatCell: {
          range: {
            sheetId: destSheetId,
            startRowIndex: rowZero,
            endRowIndex: rowZero + 1,
            startColumnIndex: targetColAfter,
            endColumnIndex: targetColAfter + 1,
          },
          cell: {
            userEnteredFormat: {
              textFormat: {
                bold: true,
                foregroundColor: { red: 0.8, green: 0, blue: 0 },
              },
            },
          },
          fields: "userEnteredFormat.textFormat(bold,foregroundColor)",
        },
      });
    } else if (patch.targetFontAction === "set_black_regular") {
      batchReqs.push({
        repeatCell: {
          range: {
            sheetId: destSheetId,
            startRowIndex: rowZero,
            endRowIndex: rowZero + 1,
            startColumnIndex: targetColAfter,
            endColumnIndex: targetColAfter + 1,
          },
          cell: {
            userEnteredFormat: {
              textFormat: {
                bold: false,
                foregroundColor: { red: 0, green: 0, blue: 0 },
              },
            },
          },
          fields: "userEnteredFormat.textFormat(bold,foregroundColor)",
        },
      });
    }

    // Highlight QA status & note cells by highest severity
    if (patch.highestSeverity !== "ok") {
      const bg =
        patch.highestSeverity === "error"
          ? { red: 0.99, green: 0.91, blue: 0.9 }
          : patch.highestSeverity === "warn"
            ? { red: 1, green: 0.97, blue: 0.88 }
            : { red: 0.91, green: 0.95, blue: 1 };
      batchReqs.push({
        repeatCell: {
          range: {
            sheetId: destSheetId,
            startRowIndex: rowZero,
            endRowIndex: rowZero + 1,
            startColumnIndex: statusColIdx,
            endColumnIndex: noteColIdx + 1,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: bg,
              wrapStrategy: "WRAP",
            },
          },
          fields: "userEnteredFormat(backgroundColor,wrapStrategy)",
        },
      });
    }
  }

  // Execute structural + style batchUpdate
  await authedSheetsJson(
    token,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(destId)}:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({ requests: batchReqs }),
    },
    fetchFn,
  );

  // Step 2: Write text values (RAW) for modified target cells, pinyin, and QA columns
  const rawUpdates: Array<{ range: string; values: string[][] }> = [];
  const formulaUpdates: Array<{ range: string; values: string[][] }> = [];
  const qTitle = quoteSheetRange(finalTitle);
  const mainHeaderExcelRow = mainHeaderZeroIdx + 1;

  const statusColLet = colIndexToLetters(statusColIdx);
  const noteColLet = colIndexToLetters(noteColIdx);
  const targetColLet = colIndexToLetters(targetColAfter);

  const globalBanner =
    plan.globalIssues.length > 0
      ? `全局提示: ${plan.globalIssues.map((g) => g.title).join("；")}`
      : `检查完成: 错${report.stats.errorCount} / 警${report.stats.warnCount} / 提${report.stats.infoCount}`;

  rawUpdates.push({
    range: `${qTitle}!${statusColLet}${mainHeaderExcelRow}:${noteColLet}${mainHeaderExcelRow}`,
    values: [["检查状态", "检查备注与建议"]],
  });
  if (mainHeaderExcelRow >= 2) {
    rawUpdates.push({
      range: `${qTitle}!${statusColLet}1:${noteColLet}1`,
      values: [["体检总览", globalBanner]],
    });
  }

  if (pinyinColIdx >= 0) {
    const pyLet = colIndexToLetters(pinyinColIdx);
    rawUpdates.push({
      range: `${qTitle}!${pyLet}${mainHeaderExcelRow}`,
      values: [["拼音/转写"]],
    });
  }
  if (audioPinyinColIdx >= 0) {
    const apyLet = colIndexToLetters(audioPinyinColIdx);
    rawUpdates.push({
      range: `${qTitle}!${apyLet}${mainHeaderExcelRow}`,
      values: [["音频拼音"]],
    });
  }
  if (backTransColIdx >= 0) {
    const btLet = colIndexToLetters(backTransColIdx);
    rawUpdates.push({
      range: `${qTitle}!${btLet}${mainHeaderExcelRow}`,
      values: [[`谷歌反翻译(${report.assist.backTranslateTarget})`]],
    });
  }

  // Batch per-row values contiguously when possible
  for (const ar of report.analyzedRows) {
    const patch = plan.patchesByRow.get(ar.rowIndex);
    if (!patch || patch.deleteRow) continue;
    const rNum = ar.excelRowNumber;

    if (patch.targetTextChanged || patch.clearTargetFormula) {
      rawUpdates.push({
        range: `${qTitle}!${targetColLet}${rNum}`,
        values: [[patch.finalTargetText]],
      });
    }

    if (pinyinColIdx >= 0 && report.assist.pinyinByRow[ar.rowIndex] !== undefined) {
      const pyLet = colIndexToLetters(pinyinColIdx);
      rawUpdates.push({
        range: `${qTitle}!${pyLet}${rNum}`,
        values: [[report.assist.pinyinByRow[ar.rowIndex]]],
      });
    }

    if (audioPinyinColIdx >= 0 && report.assist.audioPinyinByRow?.[ar.rowIndex] !== undefined) {
      const apyLet = colIndexToLetters(audioPinyinColIdx);
      rawUpdates.push({
        range: `${qTitle}!${apyLet}${rNum}`,
        values: [[report.assist.audioPinyinByRow[ar.rowIndex]]],
      });
    }

    if (backTransColIdx >= 0 && patch.finalTargetText.trim()) {
      const btLet = colIndexToLetters(backTransColIdx);
      const destLang = /^[a-zA-Z0-9-]{2,10}$/.test(report.assist.backTranslateTarget)
        ? report.assist.backTranslateTarget
        : "ZH";
      formulaUpdates.push({
        range: `${qTitle}!${btLet}${rNum}`,
        values: [[`=IFERROR(GoogleTranslate(${targetColLet}${rNum},"auto","${destLang}"),"")`]],
      });
    }

    rawUpdates.push({
      range: `${qTitle}!${statusColLet}${rNum}:${noteColLet}${rNum}`,
      values: [[patch.statusLabel, patch.noteSingleLine]],
    });
  }

  if (rawUpdates.length > 0) {
    await authedSheetsJson(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(destId)}/values:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "RAW",
          data: rawUpdates,
        }),
      },
      fetchFn,
    );
  }

  if (formulaUpdates.length > 0) {
    await authedSheetsJson(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(destId)}/values:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "USER_ENTERED",
          data: formulaUpdates,
        }),
      },
      fetchFn,
    );
  }

  // Step 3: Delete accepted completely-empty rows bottom-to-top (never renumbering Line IDs!)
  const rowsToDelete = [...plan.deletedRowIndices]
    .map((rIdx) => sheet.rows[rIdx]?.excelRowNumber ?? -1)
    .filter((n) => n >= 1)
    .sort((a, b) => b - a);

  if (rowsToDelete.length > 0) {
    const deleteReqs = rowsToDelete.map((excelRowNum) => ({
      deleteDimension: {
        range: {
          sheetId: destSheetId,
          dimension: "ROWS",
          startIndex: excelRowNum - 1,
          endIndex: excelRowNum,
        },
      },
    }));
    await authedSheetsJson(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(destId)}:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({ requests: deleteReqs }),
      },
      fetchFn,
    );
  }

  return {
    spreadsheetId: destId,
    sheetId: destSheetId,
    sheetTitle: finalTitle,
    sheetUrl: `https://docs.google.com/spreadsheets/d/${destId}/edit#gid=${destSheetId}`,
    appliedFixCount: plan.appliedFixCount,
    deletedEmptyRows: rowsToDelete.length,
  };
}
