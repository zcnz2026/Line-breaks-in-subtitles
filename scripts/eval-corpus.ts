import fs from "node:fs";
import path from "node:path";
import { runSubtitleLineBreakPipeline } from "../src/linebreak/ai-breaker";
import { buildAgentReviewedRun, type AgentReviewOverride } from "../src/linebreak/agent-review";
import { getLanguageGrammarProfile } from "../src/linebreak/language-profiles";
import { createSubtitleMeasurer } from "../src/linebreak/measurer";
import { resolveLineBreakSpec } from "../src/linebreak/presets";
import type { ImportedSubtitleSheet } from "../src/linebreak/types";
import { parseXlsxToSubtitleWorkbook } from "../src/linebreak/xlsx-reader";

export type EpisodeSeries = "interview" | "persecution" | "testimony";
export type SplitMode = "train" | "holdout" | "holdout2" | "all" | "blind_all";

export interface CorpusPair {
  id: string;
  series: EpisodeSeries;
  split: "train" | "holdout" | "holdout2";
  rawFile: string;
  refFile: string;
  rawPath: string;
  refPath: string;
}

const HOLDOUT_PATTERNS = [
  "专访原荷兰驻安哥拉",
  "安东尼奥",
  "重病基督徒遭中共抓捕",
  "三名六旬基督徒遭中共多种酷刑",
  "最受欢迎的经历见证评选（三）下",
  "尼日利亚・阿布贾",
];

function extractTitle(fname: string): string {
  return (fname.match(/《([^》]+)》/)?.[1] ?? fname)
    .replace(/^第\d+期[\s\u3000]*/u, "")
    .replace(/[\s\u3000]+/gu, " ")
    .trim();
}

function detectSeries(fname: string): EpisodeSeries {
  if (fname.includes("专访")) return "interview";
  if (fname.includes("经历见证")) return "testimony";
  return "persecution";
}

export function discoverCorpusPairs(baseDir = path.resolve("学习/西语2")): CorpusPair[] {
  const rawDir = path.join(baseDir, "原始稿");
  const refDir = path.join(baseDir, "断行定稿");
  const rawFiles = fs.readdirSync(rawDir).filter((f) => f.endsWith(".xlsx")).sort();
  const refFiles = fs.readdirSync(refDir).filter((f) => f.endsWith(".xlsx")).sort();

  const refByTitle = new Map(refFiles.map((f) => [extractTitle(f), f]));
  const pairs: CorpusPair[] = [];
  let origIdx = 0;
  let holdout2Idx = 0;

  for (let i = 0; i < rawFiles.length; i += 1) {
    const rawFile = rawFiles[i];
    // Skip incomplete Google Sheet export that only contains '图解定稿' (170 caption rows, missing Script tab)
    if (rawFile.includes("最受欢迎的经历见证评选（二）上") && rawFile.includes("Google 表格")) {
      continue;
    }
    const t = extractTitle(rawFile);
    const refFile =
      refByTitle.get(t) ??
      refFiles.find((rf) => {
        const rt = extractTitle(rf);
        return rt.slice(0, 8) === t.slice(0, 8) || rt.slice(-6) === t.slice(-6);
      });
    if (!refFile) {
      throw new Error(`Could not match raw file to ref: ${rawFile}`);
    }
    const series = detectSeries(rawFile);
    const isGoogleBatch = rawFile.includes("Google 表格") || refFile.includes("Google 表格");
    let split: "train" | "holdout" | "holdout2";
    let id: string;
    if (isGoogleBatch) {
      split = "holdout2";
      holdout2Idx += 1;
      id = `ble_${String(holdout2Idx).padStart(2, "0")}`;
    } else {
      origIdx += 1;
      split = HOLDOUT_PATTERNS.some((p) => rawFile.includes(p) || refFile.includes(p))
        ? "holdout"
        : "train";
      id = `${series.slice(0, 3)}_${String(origIdx).padStart(2, "0")}`;
    }
    pairs.push({
      id,
      series,
      split,
      rawFile,
      refFile,
      rawPath: path.join(rawDir, rawFile),
      refPath: path.join(refDir, refFile),
    });
  }
  return pairs;
}

export function groupSheetByLine(sheet: ImportedSubtitleSheet, targetCol: number): Map<string, { meta: string[]; screens: string[] }> {
  const map = new Map<string, { meta: string[]; screens: string[] }>();
  let curLine: string | null = null;
  let curMeta: string[] = [];
  let curScreens: string[] = [];
  const lineCol = sheet.columnMap.lineCol >= 0 ? sheet.columnMap.lineCol : 0;

  for (const row of sheet.rows) {
    const lv = (row.rawCells[lineCol] ?? "").trim().replace(/\.0$/u, "");
    const tv = (row.rawCells[targetCol] ?? "").trim();
    if (lv) {
      if (curLine !== null) {
        map.set(curLine, { meta: curMeta, screens: curScreens });
      }
      curLine = lv;
      curMeta = row.rawCells;
      curScreens = tv ? [tv] : [];
    } else if (curLine !== null && tv) {
      curScreens.push(tv);
    }
  }
  if (curLine !== null) {
    map.set(curLine, { meta: curMeta, screens: curScreens });
  }
  return map;
}

export function flattenScreens(scs: string[]): string {
  return scs
    .map((s) => s.replace(/@/g, " "))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

const ES_PROFILE = getLanguageGrammarProfile("es");

function auditStrictSpanishLine(esc: string[], rsc: string[], role: string): string[] {
  if (/^(?:Title|Caption)/i.test(role.trim()) && !/Narrator|Host/i.test(role)) {
    const eq = esc.length === rsc.length && esc.every((s, i) => s === rsc[i]);
    return eq ? [] : ["caption_broken"];
  }
  if (/^Subtitle$/i.test(role.trim())) {
    const sc = esc[0] ?? "";
    const ok = esc.length === 1 && (sc.includes("@") || sc.length <= 49);
    return ok ? [] : ["subtitle_broken"];
  }

  const measurer = createSubtitleMeasurer(resolveLineBreakSpec("es"));
  const defects: string[] = [];

  for (let sIdx = 0; sIdx < esc.length; sIdx += 1) {
    const sc = esc[sIdx];
    const atCount = (sc.match(/@/g) ?? []).length;
    if (atCount >= 2) defects.push("multi_at");
    if (sc.includes("Iglesia@de Dios") || sc.includes("Dios@Todopoderoso")) {
      defects.push("split_church_name");
    }

    const flatSc = sc.replace(/@/g, " ");
    const hasDotAt = /[.?!]["”'»]?\s*@/u.test(sc);
    const refHasDotAt = rsc.some((r) => /[.?!]["”'»]?\s*@/u.test(r));
    if (hasDotAt && !refHasDotAt && !/(?:Sr\.|Sra\.|Srta\.|Dr\.|Dra\.|Prof\.|Vol\.|Ep\.|EE\.|pág\.|núm\.)\s*@/u.test(sc)) {
      defects.push("dot_at");
    }
    if (
      esc.length >= 2 &&
      /(?<!Sr|Sra|Srta|Dr|Dra|Prof|Vol|Ep|EE)[.?!]\s+[¡¿"A-ZÁÉÍÓÚÑ]/u.test(flatSc) &&
      !rsc.some((r) => /(?<!Sr|Sra|Srta|Dr|Dra|Prof|Vol|Ep|EE)[.?!]\s+[¡¿"A-ZÁÉÍÓÚÑ]/u.test(r.replace(/@/g, " ")))
    ) {
      defects.push("unsplit_two_sentences");
    }

    const parts = sc.split("@");
    if (parts.length === 1) {
      if (sc.length > 49) defects.push(`unbroken_gt49(${sc.length})`);
    } else {
      const [a, b] = parts;
      const la = measurer.measure(a);
      const lb = measurer.measure(b);
      if (la > 49 || lb > 49) defects.push(`half_gt49(${la}/${lb})`);
      if (measurer.measure(sc) > 91) defects.push(`screen_gt91(${measurer.measure(sc)})`);
      const ratio = la / Math.max(1, lb);
      if (ratio < 0.3 || ratio > 3.25) defects.push(`bad_ratio(${la}:${lb})`);
      if (la <= 17 && lb > 46 && !/^[¿¡"“«]/u.test(b.trim()) && /,\s*@/u.test(sc)) {
        // Unbalanced opener comma pushed bottom > 46
        defects.push(`unbalanced_opener_overflow(${la}@${lb})`);
      }

      // Check orphan function word at '@'
      const leftTrim = a.trim();
      const leftClean = leftTrim.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
      const leftNoQuote = leftTrim.replace(/["”»’')]+$/u, "");
      const hasPunct = /[,;:.?!\u2014\u2013]$/u.test(leftNoQuote);
      if (!hasPunct) {
        const leftWords = leftTrim.split(/\s+/);
        const prevClean =
          leftWords.length >= 2
            ? leftWords[leftWords.length - 2].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase()
            : "";
        const rightClean = b.trim().split(/\s+/)[0]?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() ?? "";
        const isValidCompQue =
          leftClean === "que" &&
          prevClean !== "lo" &&
          !/^(?:el|la|los|las)$/u.test(prevClean) &&
          prevClean.length >= 2;
        const isPronDem =
          /^(?:este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas)$/u.test(leftClean) &&
          /^(?:es|son|era|eran|fue|fueron|tiene|tienen|puede|pueden|la|lo|se|no)$/u.test(rightClean);
        if (!isValidCompQue && !isPronDem && ES_PROFILE.nonFinalWords.has(leftClean)) {
          defects.push(`orphan_at(${leftClean})`);
        }
        if (/^(?:muy|tan|más|menos|solo|sólo|apenas|casi)$/u.test(leftClean)) {
          defects.push(`split_deg_or_focus(${leftClean})`);
        }
      }
    }

    if (esc.length > 1 && measurer.measure(sc) < 14 && !rsc.some((r) => r.length < 15)) {
      defects.push(`tiny_screen(${measurer.measure(sc)})`);
    }

    if (sIdx < esc.length - 1) {
      const scTrim = sc.replace(/@/g, " ").trim();
      const scNoQ = scTrim.replace(/["”»’')]+$/u, "");
      const scWords = scTrim.split(/\s+/);
      const lastClean = scWords[scWords.length - 1]?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() ?? "";
      const prevClean =
        scWords.length >= 2
          ? scWords[scWords.length - 2].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase()
          : "";
      if (!/[,;:.?!\u2014\u2013]$/u.test(scNoQ)) {
        const isValidCompQue =
          lastClean === "que" && prevClean !== "lo" && !/^(?:el|la|los|las)$/u.test(prevClean) && prevClean.length >= 2;
        if (!isValidCompQue && ES_PROFILE.nonFinalWords.has(lastClean)) {
          defects.push(`orphan_screen_end(${lastClean})`);
        }
      }
      if (/,\s*$/.test(scNoQ) && /^(?:y|e|o|u|pero|sino)$/u.test(lastClean)) {
        defects.push(`parenthetical_conj_end(${lastClean},)`);
      }
    }
  }
  return defects;
}

function parseArgs(argv: string[]) {
  let split: SplitMode = "train";
  let dumpDiffs = "";
  let overridesDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--split" && argv[i + 1]) split = argv[++i] as SplitMode;
    else if (argv[i] === "--dump-diffs" && argv[i + 1]) dumpDiffs = argv[++i];
    else if (argv[i] === "--overrides-dir" && argv[i + 1]) overridesDir = argv[++i];
  }
  return { split, dumpDiffs, overridesDir };
}

async function main() {
  const { split, dumpDiffs, overridesDir } = parseArgs(process.argv.slice(2));
  if (dumpDiffs && split !== "train") {
    throw new Error("--dump-diffs is strictly forbidden outside --split train to prevent hold-out leakage!");
  }

  const allPairs = discoverCorpusPairs();
  const pairs =
    split === "all"
      ? allPairs
      : split === "blind_all"
        ? allPairs.filter((p) => p.split === "holdout" || p.split === "holdout2")
        : allPairs.filter((p) => p.split === split);
  const spec = resolveLineBreakSpec("es");

  const seriesTotals: Record<
    EpisodeSeries,
    { eps: number; aligned: number; exact: number; zeroRework: number; longAligned: number; longExact: number; defects: Record<string, number> }
  > = {
    interview: { eps: 0, aligned: 0, exact: 0, zeroRework: 0, longAligned: 0, longExact: 0, defects: {} },
    persecution: { eps: 0, aligned: 0, exact: 0, zeroRework: 0, longAligned: 0, longExact: 0, defects: {} },
    testimony: { eps: 0, aligned: 0, exact: 0, zeroRework: 0, longAligned: 0, longExact: 0, defects: {} },
  };

  const dumpedDiffs: Array<{
    epId: string;
    series: EpisodeSeries;
    line: string;
    role: string;
    inTime: string;
    outTime: string;
    zh: string;
    en: string;
    esc: string[];
    rsc: string[];
    defects: string[];
  }> = [];

  for (const p of pairs) {
    const rawWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(p.rawPath)), p.rawFile);
    const rawSheet = rawWb.sheets[rawWb.activeSheetName];
    const refWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(p.refPath)), p.refFile);
    const refSheet = refWb.sheets[refWb.activeSheetName];

    let overrides: AgentReviewOverride[] = [];
    if (overridesDir) {
      const ovFile = path.join(overridesDir, `${p.id}_overrides.json`);
      if (fs.existsSync(ovFile)) {
        overrides = JSON.parse(fs.readFileSync(ovFile, "utf8"));
      }
    }

    const run =
      overrides.length > 0
        ? buildAgentReviewedRun(rawSheet, spec, overrides).run
        : await runSubtitleLineBreakPipeline(rawSheet, spec, { useAi: false });

    const refMap = groupSheetByLine(refSheet, refSheet.columnMap.targetCol);
    const lineCol = rawSheet.columnMap.lineCol >= 0 ? rawSheet.columnMap.lineCol : 0;
    const rawRoleCol = rawSheet.columnMap.characterCol >= 0 ? rawSheet.columnMap.characterCol : 3;
    const refRoleCol = refSheet.columnMap.characterCol >= 0 ? refSheet.columnMap.characterCol : 3;
    const zhCol = rawSheet.columnMap.chineseCol >= 0 ? rawSheet.columnMap.chineseCol : 4;
    const enCol = rawSheet.columnMap.englishCol >= 0 ? rawSheet.columnMap.englishCol : 5;
    const inCol = rawSheet.columnMap.inTimeCol >= 0 ? rawSheet.columnMap.inTimeCol : 1;
    const outCol = rawSheet.columnMap.outTimeCol >= 0 ? rawSheet.columnMap.outTimeCol : 2;

    const st = seriesTotals[p.series];
    st.eps += 1;
    let epAligned = 0;
    let epExact = 0;
    let epZero = 0;

    for (const row of rawSheet.rows) {
      const ln = (row.rawCells[lineCol] ?? "").trim().replace(/\.0$/u, "");
      if (!ln || !refMap.has(ln)) continue;
      const esc = run.results[row.rowIndex].screens.map((s) => s.text).filter(Boolean);
      const rEntry = refMap.get(ln)!;
      const rsc = rEntry.screens;
      if (!esc.length || !rsc.length) continue;
      if (flattenScreens(esc) !== flattenScreens(rsc)) continue;

      const isLong = esc.length > 1 || rsc.length > 1 || esc[0].includes("@") || rsc[0].includes("@");
      const role = (row.rawCells[rawRoleCol] || rEntry.meta[refRoleCol] || "").trim();

      epAligned += 1;
      st.aligned += 1;
      if (isLong) st.longAligned += 1;

      const isExact = esc.length === rsc.length && esc.every((s, idx) => s === rsc[idx]);
      if (isExact) {
        epExact += 1;
        epZero += 1;
        st.exact += 1;
        st.zeroRework += 1;
        if (isLong) st.longExact += 1;
      } else {
        const defs = auditStrictSpanishLine(esc, rsc, role);
        if (defs.length === 0) {
          epZero += 1;
          st.zeroRework += 1;
        } else {
          for (const d of defs) {
            const k = d.split("(")[0];
            st.defects[k] = (st.defects[k] ?? 0) + 1;
          }
        }
        if (dumpDiffs) {
          dumpedDiffs.push({
            epId: p.id,
            series: p.series,
            line: ln,
            role: role.replace(/\s+/g, " "),
            inTime: (row.rawCells[inCol] ?? "").trim(),
            outTime: (row.rawCells[outCol] ?? "").trim(),
            zh: (row.rawCells[zhCol] ?? "").trim(),
            en: (row.rawCells[enCol] ?? "").trim(),
            esc,
            rsc,
            defects: defs,
          });
        }
      }
    }

    const pctE = epAligned ? ((epExact / epAligned) * 100).toFixed(1) : "0.0";
    const pctZ = epAligned ? ((epZero / epAligned) * 100).toFixed(2) : "0.00";
    console.log(
      `[${p.split.toUpperCase()}][${p.id}] ${p.series.padEnd(11)} | Exact=${epExact}/${epAligned} (${pctE}%) | ZeroRework=${epZero}/${epAligned} (${pctZ}%) | rawCol=${rawSheet.columnMap.targetCol} refCol=${refSheet.columnMap.targetCol} | ${p.rawFile.slice(0, 34)}`,
    );
  }

  let ta = 0;
  let te = 0;
  let tz = 0;
  let tla = 0;
  let tle = 0;
  console.log(`\n=== ${split.toUpperCase()} SERIES SUMMARY ===`);
  for (const series of ["interview", "persecution", "testimony"] as const) {
    const s = seriesTotals[series];
    if (s.eps === 0) continue;
    ta += s.aligned;
    te += s.exact;
    tz += s.zeroRework;
    tla += s.longAligned;
    tle += s.longExact;
    console.log(
      `  ${series.padEnd(11)} (${s.eps} eps): Exact=${s.exact}/${s.aligned} (${((s.exact / s.aligned) * 100).toFixed(2)}%) | Long(>46)=${s.longExact}/${s.longAligned} (${((s.longExact / s.longAligned) * 100).toFixed(2)}%) | ZeroRework=${s.zeroRework}/${s.aligned} (${((s.zeroRework / s.aligned) * 100).toFixed(2)}%)`,
    );
    const topDefs = Object.entries(s.defects)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
    if (topDefs.length) console.log(`    Top defects:`, topDefs);
  }
  console.log(
    `  TOTAL       (${pairs.length} eps): Exact=${te}/${ta} (${((te / ta) * 100).toFixed(2)}%) | Long(>46)=${tle}/${tla} (${((tle / tla) * 100).toFixed(2)}%) | ZeroRework=${tz}/${ta} (${((tz / ta) * 100).toFixed(2)}%)`,
  );

  if (dumpDiffs) {
    fs.mkdirSync(path.dirname(path.resolve(dumpDiffs)), { recursive: true });
    fs.writeFileSync(path.resolve(dumpDiffs), JSON.stringify(dumpedDiffs, null, 2), "utf8");
    console.log(`Dumped ${dumpedDiffs.length} training diffs -> ${dumpDiffs}`);
  }
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith("eval-corpus")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
