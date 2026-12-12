import fs from "node:fs";
import path from "node:path";
import { parseBrokenScreensToPlan } from "../src/linebreak/agent-review";
import {
  cleanCorpusToken,
  type CorpusBreakModel,
  getDurationBucket,
  getScreenLenBucket,
  getTokenPosTag,
} from "../src/linebreak/corpus-model";
import { buildRowBreakContext } from "../src/linebreak/es-syntax";
import { createSubtitleMeasurer } from "../src/linebreak/measurer";
import { resolveLineBreakSpec } from "../src/linebreak/presets";
import { normalizeSourceSubtitle, tokenizeSubtitle } from "../src/linebreak/tokenizer";
import { parseXlsxToSubtitleWorkbook } from "../src/linebreak/xlsx-reader";
import { discoverCorpusPairs, flattenScreens, groupSheetByLine } from "./eval-corpus";

interface BreakCounts {
  brk: number;
  non: number;
}

function addCount(map: Map<string, BreakCounts>, key: string, isBreak: boolean) {
  let e = map.get(key);
  if (!e) {
    e = { brk: 0, non: 0 };
    map.set(key, e);
  }
  if (isBreak) e.brk += 1;
  else e.non += 1;
}

const THEOLOGICAL_ALLOW = new Set([
  "dios", "señor", "cristo", "jesús", "espíritu", "santo", "iglesia", "biblia",
  "palabra", "creador", "todopoderoso", "él", "su", "sus",
]);

function centeredLogOdds(brk: number, non: number, baseProb: number, priorStrength = 10): number {
  const pseudoBrk = baseProb * priorStrength;
  const pseudoNon = (1 - baseProb) * priorStrength;
  const p = (brk + pseudoBrk) / (brk + non + priorStrength);
  const clampedP = Math.max(0.005, Math.min(0.995, p));
  const clampedB = Math.max(0.005, Math.min(0.995, baseProb));
  return Math.log(clampedP / (1 - clampedP)) - Math.log(clampedB / (1 - clampedB));
}

async function main() {
  const spec = resolveLineBreakSpec("es");
  const measurer = createSubtitleMeasurer(spec);
  const trainPairs = discoverCorpusPairs().filter((p) => p.split === "train");
  console.log(`Training corpus model strictly on ${trainPairs.length} training episodes...`);

  let trainedLines = 0;
  let noPunctTotal = 0;
  let noPunctBrk = 0;
  let punctTotal = 0;
  let punctBrk = 0;

  const posPairCounts = new Map<string, BreakCounts>();
  const posTriLeftCounts = new Map<string, BreakCounts>();
  const posTriRightCounts = new Map<string, BreakCounts>();
  const leftWordCounts = new Map<string, BreakCounts>();
  const rightWordCounts = new Map<string, BreakCounts>();
  const wordPairCounts = new Map<string, BreakCounts>();
  const wordCaseStats = new Map<string, { lower: number; upperMid: number }>();

  const screenPriorCounts = new Map<string, { total: number; twoPlus: number }>();
  const boilerplateTracker = new Map<string, Map<string, Set<string>>>();

  // Diagnostics for generalizable rules
  let twoSent47_59_1sc = 0;
  let twoSent47_59_2sc = 0;
  let whiteCaptionBroken = 0;
  let whiteCaptionKept = 0;
  const discourseStartersAfterBreak = new Map<string, BreakCounts>();

  const recordCase = (raw: string, tokIdx: number) => {
    const clean = cleanCorpusToken(raw);
    if (!clean) return;
    let st = wordCaseStats.get(clean);
    if (!st) {
      st = { lower: 0, upperMid: 0 };
      wordCaseStats.set(clean, st);
    }
    const stripped = raw.trim().replace(/^["«“'¿¡(]+/u, "");
    if (tokIdx > 0 && /^\p{Lu}/u.test(stripped)) st.upperMid += 1;
    else st.lower += 1;
  };

  for (const p of trainPairs) {
    const rawWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(p.rawPath)), p.rawFile);
    const rawSheet = rawWb.sheets[rawWb.activeSheetName];
    const refWb = await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(p.refPath)), p.refFile);
    const refSheet = refWb.sheets[refWb.activeSheetName];

    const refMap = groupSheetByLine(refSheet, refSheet.columnMap.targetCol);
    const lineCol = rawSheet.columnMap.lineCol >= 0 ? rawSheet.columnMap.lineCol : 0;
    const roleCol = rawSheet.columnMap.characterCol >= 0 ? rawSheet.columnMap.characterCol : 3;
    const zhCol = rawSheet.columnMap.chineseCol >= 0 ? rawSheet.columnMap.chineseCol : 4;
    const enCol = rawSheet.columnMap.englishCol >= 0 ? rawSheet.columnMap.englishCol : 5;
    const inCol = rawSheet.columnMap.inTimeCol >= 0 ? rawSheet.columnMap.inTimeCol : 1;
    const outCol = rawSheet.columnMap.outTimeCol >= 0 ? rawSheet.columnMap.outTimeCol : 2;

    for (const row of rawSheet.rows) {
      const ln = (row.rawCells[lineCol] ?? "").trim().replace(/\.0$/u, "");
      if (!ln || !refMap.has(ln)) continue;
      const rawTarget = (row.rawCells[rawSheet.columnMap.targetCol] ?? "").trim();
      if (!rawTarget) continue;
      const clean = normalizeSourceSubtitle(rawTarget, spec);
      const tokens = tokenizeSubtitle(clean, spec);
      if (tokens.length < 2) continue;

      const rEntry = refMap.get(ln)!;
      const rsc = rEntry.screens;
      const role = (rEntry.meta[roleCol] ?? row.rawCells[roleCol] ?? "").trim();

      if (flattenScreens([clean]) !== flattenScreens(rsc)) continue;

      if (/\b(?:title|caption)\b/i.test(role) && !row.isGreenHighlight) {
        if (rsc.some((s) => s.includes("@")) || rsc.length > 1) whiteCaptionBroken += 1;
        else whiteCaptionKept += 1;
      }
      if (/\b(?:title|caption|subtitle)\b/i.test(role)) continue;

      const plan = parseBrokenScreensToPlan(tokens, rsc, spec);
      if (!plan) continue;

      trainedLines += 1;
      const totalM = measurer.measure(clean);

      // Boilerplate tracker (exact screen-break patterns recurring across >=3 episodes)
      const flatKey = clean.replace(/\s+/g, " ").trim();
      let bpMap = boilerplateTracker.get(flatKey);
      if (!bpMap) {
        bpMap = new Map();
        boilerplateTracker.set(flatKey, bpMap);
      }
      const sig = JSON.stringify(rsc);
      let epSet = bpMap.get(sig);
      if (!epSet) {
        epSet = new Set();
        bpMap.set(sig, epSet);
      }
      epSet.add(p.id);

      // Screen-count pacing priors for 70..94
      const rowCtx = buildRowBreakContext({
        inTime: row.rawCells[inCol],
        outTime: row.rawCells[outCol],
        chineseRef: row.rawCells[zhCol],
        englishRef: row.rawCells[enCol],
        role,
      });
      const lenB = getScreenLenBucket(totalM);
      if (lenB) {
        const hasComma = /,/.test(clean.slice(0, -1)) ? 1 : 0;
        const durB = getDurationBucket(rowCtx.durationSec);
        const zhB = (rowCtx.zhMidClauses ?? 0) >= 1 ? 1 : 0;
        for (const dKey of [durB, "all"]) {
          const pk = `${lenB}|${hasComma}|${dKey}|${zhB}`;
          let sp = screenPriorCounts.get(pk);
          if (!sp) {
            sp = { total: 0, twoPlus: 0 };
            screenPriorCounts.set(pk, sp);
          }
          sp.total += 1;
          if (rsc.length >= 2) sp.twoPlus += 1;
        }
      }

      if (totalM >= 47 && totalM <= 59 && /[.?!]\s+[¡¿"A-ZÁÉÍÓÚÑ]/u.test(clean.slice(0, -1))) {
        if (rsc.length === 1) twoSent47_59_1sc += 1;
        else twoSent47_59_2sc += 1;
      }

      if (totalM <= spec.singleMax) continue;

      const breakIndices = new Set<number>();
      for (const e of plan.screenEnds) {
        if (e < tokens.length) breakIndices.add(e);
      }
      for (const a of plan.atSplits) {
        if (a !== null && a > 0 && a < tokens.length) breakIndices.add(a);
      }

      for (let i = 0; i < tokens.length; i += 1) {
        recordCase(tokens[i].text, i);
      }

      for (let splitIdx = 1; splitIdx < tokens.length; splitIdx += 1) {
        const isBreak = breakIndices.has(splitIdx);
        const leftTag = getTokenPosTag(tokens, splitIdx - 1, "left", "es");
        const rightTag = getTokenPosTag(tokens, splitIdx, "right", "es");
        const prevTag = splitIdx >= 2 ? getTokenPosTag(tokens, splitIdx - 2, "left", "es") : "BOS";
        const nextTag = splitIdx + 1 < tokens.length ? getTokenPosTag(tokens, splitIdx + 1, "right", "es") : "EOS";

        const isPunctLeft = leftTag === "PUNCT_COMMA" || leftTag === "PUNCT_SEMI" || leftTag === "PUNCT_END";
        if (isPunctLeft) {
          punctTotal += 1;
          if (isBreak) punctBrk += 1;
        } else {
          noPunctTotal += 1;
          if (isBreak) noPunctBrk += 1;
        }

        addCount(posPairCounts, `${leftTag}|${rightTag}`, isBreak);
        addCount(posTriLeftCounts, `${prevTag}+${leftTag}|${rightTag}`, isBreak);
        addCount(posTriRightCounts, `${leftTag}|${rightTag}+${nextTag}`, isBreak);

        const lClean = cleanCorpusToken(tokens[splitIdx - 1].text);
        const rClean = cleanCorpusToken(tokens[splitIdx].text);
        if (!isPunctLeft && lClean && rClean) {
          addCount(leftWordCounts, lClean, isBreak);
          addCount(rightWordCounts, rClean, isBreak);
          addCount(wordPairCounts, `${lClean}|${rClean}`, isBreak);
        }

        if (isPunctLeft && lClean) {
          addCount(discourseStartersAfterBreak, `${lClean},`, isBreak);
        }
      }
    }
  }

  const baseNoPunctRate = noPunctBrk / Math.max(1, noPunctTotal);
  const basePunctRate = punctBrk / Math.max(1, punctTotal);

  const isProperNameToken = (w: string): boolean => {
    if (THEOLOGICAL_ALLOW.has(w)) return false;
    const st = wordCaseStats.get(w);
    if (!st) return false;
    const tot = st.lower + st.upperMid;
    return tot > 0 && st.upperMid / tot >= 0.45;
  };

  const posPairWeights: Record<string, number> = {};
  for (const [k, c] of posPairCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 30) continue;
    const isP = k.startsWith("PUNCT_COMMA|") || k.startsWith("PUNCT_SEMI|") || k.startsWith("PUNCT_END|");
    const base = isP ? basePunctRate : baseNoPunctRate;
    const lo = centeredLogOdds(c.brk, c.non, base, 16) * 8.5;
    const val = Math.max(-22, Math.min(22, Math.round(lo * 10) / 10));
    if (Math.abs(val) >= 0.5) posPairWeights[k] = val;
  }

  const posTriLeftWeights: Record<string, number> = {};
  for (const [k, c] of posTriLeftCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 25) continue;
    const pairKey = k.split("+").slice(1).join("+");
    const pairEntry = posPairCounts.get(pairKey);
    const pairRate = pairEntry ? (pairEntry.brk + 1) / (pairEntry.brk + pairEntry.non + 2) : baseNoPunctRate;
    const res = centeredLogOdds(c.brk, c.non, pairRate, 18) * 4.5;
    const val = Math.max(-10, Math.min(10, Math.round(res * 10) / 10));
    if (Math.abs(val) >= 0.8) posTriLeftWeights[k] = val;
  }

  const posTriRightWeights: Record<string, number> = {};
  for (const [k, c] of posTriRightCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 25) continue;
    const pairKey = k.split("+")[0];
    const pairEntry = posPairCounts.get(pairKey);
    const pairRate = pairEntry ? (pairEntry.brk + 1) / (pairEntry.brk + pairEntry.non + 2) : baseNoPunctRate;
    const res = centeredLogOdds(c.brk, c.non, pairRate, 18) * 4.5;
    const val = Math.max(-10, Math.min(10, Math.round(res * 10) / 10));
    if (Math.abs(val) >= 0.8) posTriRightWeights[k] = val;
  }

  const leftWordWeights: Record<string, number> = {};
  for (const [w, c] of leftWordCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 15 || isProperNameToken(w)) continue;
    const lo = centeredLogOdds(c.brk, c.non, baseNoPunctRate, 18) * 6.0;
    const val = Math.max(-15, Math.min(15, Math.round(lo * 10) / 10));
    if (Math.abs(val) >= 1.2) leftWordWeights[w] = val;
  }

  const rightWordWeights: Record<string, number> = {};
  for (const [w, c] of rightWordCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 15 || isProperNameToken(w)) continue;
    const lo = centeredLogOdds(c.brk, c.non, baseNoPunctRate, 18) * 6.0;
    const val = Math.max(-15, Math.min(15, Math.round(lo * 10) / 10));
    if (Math.abs(val) >= 1.2) rightWordWeights[w] = val;
  }

  const wordPairWeights: Record<string, number> = {};
  for (const [k, c] of wordPairCounts.entries()) {
    const tot = c.brk + c.non;
    if (tot < 12) continue;
    const [lw, rw] = k.split("|");
    if (isProperNameToken(lw) || isProperNameToken(rw)) continue;
    const lo = centeredLogOdds(c.brk, c.non, baseNoPunctRate, 16) * 7.5;
    const val = Math.max(-20, Math.min(20, Math.round(lo * 10) / 10));
    if (Math.abs(val) >= 1.5) wordPairWeights[k] = val;
  }

  const screenSplitPriors: Record<string, { total: number; twoPlus: number; prob: number }> = {};
  for (const [k, sp] of screenPriorCounts.entries()) {
    if (sp.total >= 10) {
      screenSplitPriors[k] = {
        total: sp.total,
        twoPlus: sp.twoPlus,
        prob: Math.round((sp.twoPlus / sp.total) * 1000) / 1000,
      };
    }
  }

  const boilerplatePlans: Record<string, string[]> = {};
  for (const [flatKey, sigMap] of boilerplateTracker.entries()) {
    let bestSig = "";
    let bestEps = 0;
    let totalEps = 0;
    for (const [sig, epSet] of sigMap.entries()) {
      totalEps += epSet.size;
      if (epSet.size > bestEps) {
        bestEps = epSet.size;
        bestSig = sig;
      }
    }
    if (bestEps >= 3 && bestEps / Math.max(1, totalEps) >= 0.75) {
      const parsed = JSON.parse(bestSig) as string[];
      const allLinesWithinSoftLimit = parsed.every((sc) =>
        sc.split("@").every((part) => measurer.measure(part) <= measurer.softNoBreakLimit),
      );
      if (allLinesWithinSoftLimit && (parsed.length > 1 || parsed.some((s) => s.includes("@")))) {
        boilerplatePlans[flatKey] = parsed;
      }
    }
  }

  const model: CorpusBreakModel = {
    langCode: "es",
    trainedEpisodes: trainPairs.length,
    trainedLines,
    baseNoPunctRate: Math.round(baseNoPunctRate * 10000) / 10000,
    basePunctRate: Math.round(basePunctRate * 10000) / 10000,
    posPairWeights,
    posTriLeftWeights,
    posTriRightWeights,
    leftWordWeights,
    rightWordWeights,
    wordPairWeights,
    screenSplitPriors,
    boilerplatePlans,
  };

  const outPath = path.resolve("src/linebreak/models/es-corpus-model.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(model, null, 2), "utf8");

  console.log(`\nTrained ES Corpus Model saved -> ${outPath}`);
  console.log(`  Lines=${trainedLines} | BaseNoPunctRate=${model.baseNoPunctRate} | BasePunctRate=${model.basePunctRate}`);
  console.log(`  POS pairs=${Object.keys(posPairWeights).length} | POS triL=${Object.keys(posTriLeftWeights).length} | POS triR=${Object.keys(posTriRightWeights).length}`);
  console.log(`  Structural words L=${Object.keys(leftWordWeights).length}, R=${Object.keys(rightWordWeights).length}, pairs=${Object.keys(wordPairWeights).length}`);
  console.log(`  ScreenSplitPriors=${Object.keys(screenSplitPriors).length} | RecurringBoilerplate(ep>=3)=${Object.keys(boilerplatePlans).length}`);

  console.log("\n=== Empirical Diagnostics (22 Training Episodes) ===");
  console.log(`  Two-sentence rows 47..59 chars: 1sc=${twoSent47_59_1sc}, 2sc=${twoSent47_59_2sc}`);
  console.log(`  White-background Title/Caption rows: keptUnbroken=${whiteCaptionKept}, broken=${whiteCaptionBroken}`);

  console.log("\nTop Positive Word Pairs:");
  console.log(
    Object.entries(wordPairWeights)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15),
  );
  console.log("\nTop Negative Word Pairs:");
  console.log(
    Object.entries(wordPairWeights)
      .sort((a, b) => a[1] - b[1])
      .slice(0, 15),
  );
  console.log("\nTop Positive POS Pairs:");
  console.log(
    Object.entries(posPairWeights)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15),
  );
  console.log("\nTop Negative POS Pairs:");
  console.log(
    Object.entries(posPairWeights)
      .sort((a, b) => a[1] - b[1])
      .slice(0, 15),
  );
  console.log("\nScreen Split Priors (75-89 buckets, all durations):");
  for (const [k, v] of Object.entries(screenSplitPriors).sort()) {
    if (k.includes("|all|")) console.log(`  ${k}: twoPlus=${v.twoPlus}/${v.total} (${(v.prob * 100).toFixed(1)}%)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
