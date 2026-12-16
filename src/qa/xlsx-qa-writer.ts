import type { ImportedSubtitleSheet } from "../linebreak/types";
import { colIndexToLetters } from "../linebreak/xlsx-writer";
import { buildQaAppliedPlan } from "./fix-plan";
import type { QaRunReport } from "./types";

function escXml(s: string): string {
  return (s || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createStoredZip(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data);
    const len = f.data.length;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, len, true);
    lv.setUint32(22, len, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, f.data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, len, true);
    cv.setUint32(24, len, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + len;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

interface QaStyleKey {
  bold: boolean;
  fontRgb: string | null;
  fillRgb: string | null;
  bordered: boolean;
  center: boolean;
}

class QaStyleRegistry {
  private fontMap = new Map<string, number>();
  private fonts: Array<{ bold: boolean; rgb: string | null }> = [];
  private fillMap = new Map<string, number>();
  private fills: string[] = [];
  private xfMap = new Map<string, number>();
  private xfs: Array<{ fontId: number; fillId: number; bordered: boolean; center: boolean }> = [];

  constructor() {
    this.getIndex({ bold: false, fontRgb: null, fillRgb: null, bordered: false, center: false });
  }

  private sanitizeHex6(raw: string | null): string | null {
    if (!raw || raw.length < 6) return null;
    const h = raw.slice(-6).toUpperCase();
    return /^[0-9A-F]{6}$/.test(h) ? h : null;
  }

  getIndex(key: QaStyleKey): number {
    const fontHex = this.sanitizeHex6(key.fontRgb);
    const cleanFont = fontHex && fontHex !== "000000" ? fontHex : null;
    const fKey = `${key.bold ? 1 : 0}|${cleanFont ?? ""}`;
    let fontId = this.fontMap.get(fKey);
    if (fontId === undefined) {
      fontId = this.fonts.length;
      this.fonts.push({ bold: key.bold, rgb: cleanFont });
      this.fontMap.set(fKey, fontId);
    }

    const cleanFill = this.sanitizeHex6(key.fillRgb);
    let fillId = 0;
    if (cleanFill && cleanFill !== "FFFFFF" && cleanFill !== "000000") {
      const existing = this.fillMap.get(cleanFill);
      if (existing !== undefined) {
        fillId = existing;
      } else {
        fillId = 2 + this.fills.length;
        this.fills.push(cleanFill);
        this.fillMap.set(cleanFill, fillId);
      }
    }

    const xKey = `${fontId}|${fillId}|${key.bordered ? 1 : 0}|${key.center ? 1 : 0}`;
    const existXf = this.xfMap.get(xKey);
    if (existXf !== undefined) return existXf;
    const id = this.xfs.length;
    this.xfs.push({ fontId, fillId, bordered: key.bordered, center: key.center });
    this.xfMap.set(xKey, id);
    return id;
  }

  buildXml(fontFamily: string, fontSizePt: number): string {
    const fontsXml = this.fonts
      .map((f) => {
        const b = f.bold ? "<b/>" : "";
        const c = f.rgb ? `<color rgb="FF${f.rgb}"/>` : `<color rgb="FF000000"/>`;
        return `<font>${b}<sz val="${fontSizePt}"/>${c}<name val="${escXml(fontFamily)}"/></font>`;
      })
      .join("");
    const fillsXml = [
      `<fill><patternFill patternType="none"/></fill>`,
      `<fill><patternFill patternType="gray125"/></fill>`,
      ...this.fills.map(
        (rgb) => `<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`,
      ),
    ].join("");
    const bordersXml = `<border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD9D9D9"/></left><right style="thin"><color rgb="FFD9D9D9"/></right><top style="thin"><color rgb="FFD9D9D9"/></top><bottom style="thin"><color rgb="FFD9D9D9"/></bottom><diagonal/></border>`;
    const xfsXml = this.xfs
      .map((x) => {
        const align = x.center
          ? `<alignment horizontal="center" vertical="center" wrapText="1"/>`
          : `<alignment horizontal="left" vertical="center" wrapText="1"/>`;
        return `<xf numFmtId="0" fontId="${x.fontId}" fillId="${x.fillId}" borderId="${x.bordered ? 1 : 0}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${align}</xf>`;
      })
      .join("");

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="${this.fonts.length}">${fontsXml}</fonts>
  <fills count="${2 + this.fills.length}">${fillsXml}</fills>
  <borders count="2">${bordersXml}</borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="${this.xfs.length}">${xfsXml}</cellXfs>
</styleSheet>`;
  }
}

function renderTextCell(colIdx: number, rowNum: number, val: string, styleIdx: number, isFormula = false): string {
  const ref = `${colIndexToLetters(colIdx)}${rowNum}`;
  const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : "";
  if (!val) return `<c r="${ref}"${sAttr}/>`;
  if (isFormula && val.startsWith("=")) {
    return `<c r="${ref}"${sAttr}><f>${escXml(val.slice(1))}</f></c>`;
  }
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${escXml(val)}</t></is></c>`;
}

/**
 * Exports a 2-tab `.xlsx` workbook:
 * - Tab 1 (`<原表名>_已检查`): replica sheet with accepted safe fixes applied, optional left Pinyin/BackTranslate columns, and right-side QA status & notes.
 * - Tab 2 (`检查报告汇总`): flat structured issue list for quick offline review & filtering.
 */
export function buildQaReportXlsxBytes(
  sheet: ImportedSubtitleSheet,
  report: QaRunReport,
): Uint8Array {
  const enc = new TextEncoder();
  const plan = buildQaAppliedPlan(sheet, report);
  const styles = new QaStyleRegistry();

  const origCols = Math.max(
    sheet.colWidths.length,
    sheet.headerRows[sheet.headerRows.length - 1]?.length ?? 0,
    sheet.columnMap.targetCol + 1,
  );
  const hasBackTrans = report.assist.insertBackTranslateCol;
  const hasPinyin = Object.keys(report.assist.pinyinByRow).length > 0;

  // Build output column mapping: original columns, inserting optional BackTrans & Pinyin immediately left of targetCol, plus Status & Note at right
  type OutColSpec =
    | { kind: "orig"; srcCol: number; width: number | null; hidden: boolean }
    | { kind: "back_trans"; width: number }
    | { kind: "pinyin"; width: number }
    | { kind: "qa_status"; width: number }
    | { kind: "qa_note"; width: number };

  const outCols: OutColSpec[] = [];
  let outTargetColIdx = sheet.columnMap.targetCol;

  for (let c = 0; c < origCols; c += 1) {
    if (c === sheet.columnMap.targetCol) {
      if (hasBackTrans) outCols.push({ kind: "back_trans", width: 28 });
      if (hasPinyin) outCols.push({ kind: "pinyin", width: 28 });
      outTargetColIdx = outCols.length;
    }
    outCols.push({
      kind: "orig",
      srcCol: c,
      width: sheet.colWidths[c] ?? null,
      hidden: Boolean(sheet.colHidden[c]),
    });
  }
  outCols.push({ kind: "qa_status", width: 16 });
  outCols.push({ kind: "qa_note", width: 46 });

  const targetColLet = colIndexToLetters(outTargetColIdx);
  const sheet1RowsXml: string[] = [];
  let outRowNum = 1;

  // Render header rows
  const mainHeaderIdx = Math.max(0, sheet.headerRows.length - 1);
  for (let hIdx = 0; hIdx < sheet.headerRows.length; hIdx += 1) {
    const hRow = sheet.headerRows[hIdx];
    const hFills = sheet.headerFillRgb[hIdx] ?? [];
    const hFonts = sheet.headerFontRgb[hIdx] ?? [];
    const hBolds = sheet.headerBold[hIdx] ?? [];
    const cellsXml: string[] = [];

    outCols.forEach((colSpec, outC) => {
      if (colSpec.kind === "orig") {
        const val = hRow[colSpec.srcCol] ?? "";
        const st = styles.getIndex({
          bold: Boolean(hBolds[colSpec.srcCol]),
          fontRgb: hFonts[colSpec.srcCol] ?? null,
          fillRgb: hFills[colSpec.srcCol] ?? null,
          bordered: true,
          center: hIdx === mainHeaderIdx,
        });
        cellsXml.push(renderTextCell(outC, outRowNum, val, st));
      } else {
        let val = "";
        if (hIdx === mainHeaderIdx) {
          if (colSpec.kind === "back_trans") val = `谷歌反翻译(${report.assist.backTranslateTarget})`;
          else if (colSpec.kind === "pinyin") val = "拼音/转写";
          else if (colSpec.kind === "qa_status") val = "检查状态";
          else val = "检查备注与建议";
        } else if (hIdx === 0 && colSpec.kind === "qa_note" && plan.globalIssues.length > 0) {
          val = `全局提示: ${plan.globalIssues.map((g) => g.title).join("；")}`;
        }
        const st = styles.getIndex({
          bold: hIdx === mainHeaderIdx,
          fontRgb: null,
          fillRgb: hIdx === mainHeaderIdx ? "E8F0FE" : null,
          bordered: true,
          center: hIdx === mainHeaderIdx,
        });
        cellsXml.push(renderTextCell(outC, outRowNum, val, st));
      }
    });

    sheet1RowsXml.push(`<row r="${outRowNum}">${cellsXml.join("")}</row>`);
    outRowNum += 1;
  }

  // Render data rows (skipping deleted completely-empty rows, preserving all Line numbers untouched!)
  for (const ar of report.analyzedRows) {
    const patch = plan.patchesByRow.get(ar.rowIndex);
    if (!patch || patch.deleteRow) continue;

    const cellsXml: string[] = [];
    const qaBg =
      patch.highestSeverity === "error"
        ? "FCE8E6"
        : patch.highestSeverity === "warn"
          ? "FEF7E0"
          : patch.highestSeverity === "info"
            ? "E8F0FE"
            : null;

    outCols.forEach((colSpec, outC) => {
      if (colSpec.kind === "orig") {
        const srcCol = colSpec.srcCol;
        const isTarget = srcCol === sheet.columnMap.targetCol;
        const val = isTarget ? patch.finalTargetText : (ar.row.rawCells[srcCol] ?? "");

        let fillRgb = ar.row.cellFillRgb[srcCol] ?? null;
        if (patch.rowFillAction === "set_green" && (isTarget || srcCol >= Math.max(0, sheet.columnMap.inTimeCol))) {
          fillRgb = "00FF00";
        } else if (patch.rowFillAction === "clear_green") {
          fillRgb = null;
        }

        let fontRgb = ar.row.cellFontRgb[srcCol] ?? null;
        let bold = Boolean(ar.row.cellBold[srcCol]);
        if (isTarget && patch.targetFontAction === "set_god_red_bold") {
          fontRgb = "CC0000";
          bold = true;
        } else if (isTarget && patch.targetFontAction === "set_black_regular") {
          fontRgb = null;
          bold = false;
        }

        const st = styles.getIndex({
          bold,
          fontRgb,
          fillRgb,
          bordered: true,
          center: srcCol === sheet.columnMap.lineCol,
        });
        cellsXml.push(renderTextCell(outC, outRowNum, val, st));
      } else if (colSpec.kind === "back_trans") {
        const safeLangTarget = /^[a-zA-Z0-9-]{2,10}$/.test(report.assist.backTranslateTarget)
          ? report.assist.backTranslateTarget
          : "ZH";
        const formula = patch.finalTargetText.trim()
          ? `=IFERROR(GoogleTranslate(${targetColLet}${outRowNum},"auto","${safeLangTarget}"),"")`
          : "";
        const st = styles.getIndex({ bold: false, fontRgb: null, fillRgb: null, bordered: true, center: false });
        cellsXml.push(renderTextCell(outC, outRowNum, formula, st, Boolean(formula)));
      } else if (colSpec.kind === "pinyin") {
        const py = report.assist.pinyinByRow[ar.rowIndex] ?? "";
        const st = styles.getIndex({ bold: false, fontRgb: null, fillRgb: null, bordered: true, center: false });
        cellsXml.push(renderTextCell(outC, outRowNum, py, st));
      } else if (colSpec.kind === "qa_status") {
        const st = styles.getIndex({
          bold: patch.highestSeverity === "error",
          fontRgb: patch.highestSeverity === "error" ? "B3261E" : null,
          fillRgb: qaBg,
          bordered: true,
          center: true,
        });
        cellsXml.push(renderTextCell(outC, outRowNum, patch.statusLabel, st));
      } else {
        const st = styles.getIndex({
          bold: false,
          fontRgb: null,
          fillRgb: qaBg,
          bordered: true,
          center: false,
        });
        cellsXml.push(renderTextCell(outC, outRowNum, patch.noteSingleLine, st));
      }
    });

    sheet1RowsXml.push(`<row r="${outRowNum}">${cellsXml.join("")}</row>`);
    outRowNum += 1;
  }

  const colDefs1 = outCols
    .map((c, idx) => {
      const w = c.width ?? 14;
      const hAttr = c.kind === "orig" && c.hidden ? ` hidden="1"` : "";
      return `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"${hAttr}/>`;
    })
    .join("");

  const frozenRows = Math.max(1, sheet.frozenRowCount || sheet.headerRows.length);
  const ws1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="${frozenRows}" topLeftCell="A${frozenRows + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr customHeight="1" defaultColWidth="14" defaultRowHeight="18"/>
  <cols>${colDefs1}</cols>
  <sheetData>${sheet1RowsXml.join("")}</sheetData>
</worksheet>`;

  // Sheet 2: Flat QA report summary
  const reportHeaders = ["序号", "表格行号", "智能行号", "级别", "模块", "问题标题", "详情说明", "原文", "建议修改", "是否已自动修复"];
  const headerSt = styles.getIndex({ bold: true, fontRgb: null, fillRgb: "E8F0FE", bordered: true, center: true });
  const sheet2RowsXml: string[] = [
    `<row r="1">${reportHeaders.map((h, i) => renderTextCell(i, 1, h, headerSt)).join("")}</row>`,
  ];
  report.issues.forEach((iss, idx) => {
    const r = idx + 2;
    const bg = iss.severity === "error" ? "FCE8E6" : iss.severity === "warn" ? "FEF7E0" : "E8F0FE";
    const rowSt = styles.getIndex({ bold: false, fontRgb: null, fillRgb: bg, bordered: true, center: false });
    const vals = [
      String(idx + 1),
      iss.excelRowNumber > 0 ? String(iss.excelRowNumber) : "全局",
      iss.smartLineId,
      iss.severity === "error" ? "错误" : iss.severity === "warn" ? "警告" : "提示",
      iss.module,
      iss.title,
      iss.detail,
      iss.originalText ?? "",
      iss.suggestedText ?? "",
      iss.acceptedFix && iss.fixKind ? "是" : "否",
    ];
    sheet2RowsXml.push(`<row r="${r}">${vals.map((v, i) => renderTextCell(i, r, v, rowSt)).join("")}</row>`);
  });

  const colDefs2 = [8, 10, 12, 8, 12, 28, 44, 34, 34, 14]
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join("");
  const ws2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr customHeight="1" defaultColWidth="14" defaultRowHeight="18"/>
  <cols>${colDefs2}</cols>
  <sheetData>${sheet2RowsXml.join("")}</sheetData>
</worksheet>`;

  const safeSheet1Name = escXml(
    `${sheet.sheetName || report.langSpec.name}_已检查`.replace(/[:\\/?*[\]]/g, "_").slice(0, 31),
  );
  const stylesXml = styles.buildXml(report.langSpec.fontFamily, report.langSpec.fontSizePt);

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${safeSheet1Name}" sheetId="1" r:id="rId1"/>
    <sheet name="检查报告汇总" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return createStoredZip([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rootRels) },
    { name: "xl/workbook.xml", data: enc.encode(workbookXml) },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode(wbRels) },
    { name: "xl/styles.xml", data: enc.encode(stylesXml) },
    { name: "xl/worksheets/sheet1.xml", data: enc.encode(ws1Xml) },
    { name: "xl/worksheets/sheet2.xml", data: enc.encode(ws2Xml) },
  ]);
}
