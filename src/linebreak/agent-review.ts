import { createSubtitleMeasurer, type SubtitleMeasurer } from "./measurer";
import { getLanguageGrammarProfile } from "./language-profiles";
import type {
  ImportedSubtitleSheet,
  LineBreakLanguageSpec,
  ProcessedSubtitleRow,
  SubtitleLineBreakRun,
} from "./types";
import { summarizeRun } from "./ai-breaker";
import {
  buildReviewNote,
  buildRowBreakContext,
  classifySubtitleRow,
  evaluateAndFinalizePlan,
  findIndependentSentenceSplits,
  generateTopBreakCandidates,
  type IndexBreakPlan,
  normalizeSourceSubtitle,
  renderTokenSlice,
  type RowBreakContext,
  solveCitationSameScreen,
  solveOptimalBreakDeterministic,
  type SubtitleToken,
  tokenizeSubtitle,
} from "./validator";
import { scoreCorpusBoundary } from "./corpus-model";

function normalizeFlatTextLocal(s: string): string {
  return s
    .replace(/@/g, " ")
    .replace(/\u2014\s+/gu, "\u2014")
    .replace(/\s+/g, " ")
    .trim();
}

export interface AgentCandidateView {
  label: string;
  screens: string[];
  metrics: string[];
}

export interface AgentReviewTaskItem {
  rowIndex: number;
  line: string;
  durationSec: number;
  role: string;
  chinese: string;
  english: string;
  rawText: string;
  totalLen: number;
  schemeBScreens: string[];
  schemeBMetrics: string[];
  candidates: AgentCandidateView[];
}

export interface AgentReviewOverride {
  rowIndex: number;
  screens: string[];
}

function formatScreenMetrics(screens: string[], measurer: SubtitleMeasurer): string[] {
  return screens.map((sc) => {
    const m = measurer.analyzeScreen(sc);
    if (m.hasAt) {
      return `${m.measuredBeforeAt}@${m.measuredAfterAt} (total=${m.measuredTotal})`;
    }
    return `${m.measuredTotal}`;
  });
}

function planToScreens(tokens: SubtitleToken[], plan: IndexBreakPlan, spec: LineBreakLanguageSpec): string[] {
  let prev = 0;
  return plan.screenEnds.map((end, idx) => {
    const s = renderTokenSlice(tokens, prev, end, plan.atSplits[idx] ?? null, spec);
    prev = end;
    return s;
  });
}

/**
 * Parses an array of broken screen strings (each containing at most one '@') back into an exact
 * token-aligned IndexBreakPlan, returning null if any word or character differs from `tokens`.
 */
export function parseBrokenScreensToPlan(
  tokens: SubtitleToken[],
  screens: string[],
  spec: LineBreakLanguageSpec,
): IndexBreakPlan | null {
  if (!Array.isArray(screens) || screens.length === 0) return null;
  const origFlat = normalizeFlatTextLocal(renderTokenSlice(tokens, 0, tokens.length, null, spec));
  const candFlat = normalizeFlatTextLocal(screens.map((s) => s.replace(/@/g, " ")).join(" "));
  if (origFlat !== candFlat) return null;

  const screenEnds: number[] = [];
  const atSplits: Array<number | null> = [];
  let cursor = 0;

  for (const rawSc of screens) {
    const sc = rawSc.trim();
    if (!sc) continue;
    const parts = sc.split("@");
    if (parts.length > 2) return null;

    if (parts.length === 1) {
      const segToks = tokenizeSubtitle(parts[0].trim(), spec);
      if (segToks.length === 0 || cursor + segToks.length > tokens.length) return null;
      for (let i = 0; i < segToks.length; i += 1) {
        if (segToks[i].text !== tokens[cursor + i].text) return null;
      }
      cursor += segToks.length;
      screenEnds.push(cursor);
      atSplits.push(null);
    } else {
      const leftToks = tokenizeSubtitle(parts[0].trim(), spec);
      const rightToks = tokenizeSubtitle(parts[1].trim(), spec);
      if (
        leftToks.length === 0 ||
        rightToks.length === 0 ||
        cursor + leftToks.length + rightToks.length > tokens.length
      ) {
        return null;
      }
      for (let i = 0; i < leftToks.length; i += 1) {
        if (leftToks[i].text !== tokens[cursor + i].text) return null;
      }
      const atIdx = cursor + leftToks.length;
      for (let i = 0; i < rightToks.length; i += 1) {
        if (rightToks[i].text !== tokens[atIdx + i].text) return null;
      }
      cursor = atIdx + rightToks.length;
      screenEnds.push(cursor);
      atSplits.push(atIdx);
    }
  }

  if (cursor !== tokens.length || screenEnds.length === 0) return null;
  return {
    screenEnds,
    atSplits,
    compactSameScreen: screenEnds.length === 1,
  };
}

/**
 * Checks that an Agent-proposed screen array obeys all hard structural & lexical redlines.
 */
export function isAgentOverrideSafe(
  tokens: SubtitleToken[],
  plan: IndexBreakPlan,
  screens: string[],
  measurer: SubtitleMeasurer,
): boolean {
  const spec = measurer.spec;
  const profile = getLanguageGrammarProfile(spec.code);

  let prev = 0;
  for (let idx = 0; idx < screens.length; idx += 1) {
    const sc = screens[idx];
    const end = plan.screenEnds[idx];
    const at = plan.atSplits[idx];
    const m = measurer.analyzeScreen(sc);

    // 1. Character limits
    const isMultiScreen = screens.length > 1;
    // In multi-screen splits, sub-screens > singleLimit (e.g. 47..49) MUST carry '@' rather than staying unsplit single lines
    if (!m.hasAt && m.measuredTotal > (isMultiScreen ? measurer.singleLimit : measurer.softNoBreakLimit)) {
      return false;
    }
    if (m.hasAt) {
      const b = m.measuredBeforeAt ?? 0;
      const a = m.measuredAfterAt ?? 0;
      // Allow up to softNoBreakLimit + 1 (50 for 46/84 char specs) when '@' protects an intact proper noun or phrase
      const phraseCushionCap = spec.mode === "char" ? measurer.softNoBreakLimit + 1 : measurer.softNoBreakLimit;
      if (b > phraseCushionCap || a > phraseCushionCap) return false;
      if (m.measuredTotal > measurer.compactSameScreenLimit) return false;
      const atLeftTok = at !== null && at > 0 ? tokens[at - 1]?.text.trim() ?? "" : "";
      const isPunctuatedAt = /[,;:.?!\u2014\u2013]["”»’')]*$/u.test(atLeftTok);
      // Allow short punctuated discourse openers/closers (e.g. "Por eso,@..." 8@44, "Así es,@..." 7@43, "...:@el fin." 35@7)
      const minSideFloor = isPunctuatedAt ? 6 : 9;
      if (b < minSideFloor || a < minSideFloor) return false;
      if (!isPunctuatedAt) {
        const ratio = a > 0 ? b / a : 99;
        if (ratio < 0.2 || ratio > 4.5) return false;
      }
    }
    if (screens.length > 1 && m.measuredTotal < 8) return false;
    // Reject tearing a short unpunctuated restrictive 'que ...' relative clause onto its own tiny screen ("...los resultados || que Dios desea.")
    if (
      spec.code === "es" &&
      screens.length > 1 &&
      idx > 0 &&
      m.measuredTotal <= 24 &&
      !/[,;:.?!\u2014\u2013]["”»’')]*$/u.test(tokens[prev - 1]?.text.trim() ?? "") &&
      /^que\b/iu.test(sc.trim())
    ) {
      return false;
    }

    // 2. Spanish multi-screen semicolon & dot-@ redlines
    if (spec.code === "es") {
      if (screens.length >= 2 && /;\s*@/u.test(sc)) return false;
      if (
        m.hasAt &&
        (screens.length >= 2 || m.measuredTotal >= 60) &&
        /[.?!]["”'»]?\s*@/u.test(sc) &&
        !/(?:Sr\.|Sra\.|Srta\.|Dr\.|Dra\.|Prof\.|Vol\.|Ep\.|EE\.|pág\.|núm\.)\s*@/u.test(sc)
      ) {
        return false;
      }
    }

    // 3. Check no orphan proclitic / broken idiom / parenthetical conjunction at '@' or at screen end
    const checkBoundary = (bIdx: number | null, isScreenSplit = false) => {
      if (bIdx === null || bIdx <= 0 || bIdx >= tokens.length) return true;
      const leftRaw = tokens[bIdx - 1].text.trim();
      const leftStripped = leftRaw.replace(/["”»’')]+$/u, "");
      const leftClean = leftRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
      const prevClean =
        bIdx >= 2 ? tokens[bIdx - 2].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() : "";
      const prev2Clean =
        bIdx >= 3 ? tokens[bIdx - 3].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() : "";
      const rightRaw = tokens[bIdx].text.trim();
      const rightClean = rightRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
      const nextRaw = bIdx + 1 < tokens.length ? tokens[bIdx + 1].text.trim() : "";
      const nextClean = nextRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();

      if (/[,;:.?!\u2014\u2013]$/u.test(leftStripped)) {
        // Reject splitting an ordinal date/year dot from its following unit/month (e.g. Serbian "2025. || godine", "10. @ decembra", German "10. @ Oktober")
        if (
          /\d\.$/u.test(leftStripped) &&
          (/^(?:godine|god|roku|éves|század|januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember|januara|februara|marta|aprila|maja|juna|jula|avgusta|septembra|oktobra|novembra|decembra|januaru|februaru|martu|aprilu|maju|junu|julu|avgustu|septembru|oktobru|novembru|decembru)/iu.test(
            rightClean,
          ) ||
            ((spec.code === "sr" || spec.code === "hr") && /^\p{Ll}/u.test(rightClean)))
        ) {
          return false;
        }
        // Reject stranding "y," / "pero," / "sino," / "es," at line or screen end
        if (
          leftStripped.endsWith(",") &&
          (profile.bareConjBeforeComma.has(leftClean) ||
            (spec.code === "es" && /^(?:es|son|era|eran|fue|fueron)$/u.test(leftClean)))
        ) {
          return false;
        }
        return true;
      }

      // Protect sacred Church & Almighty God proper names across standard alphabet languages
      if (
        (spec.code === "pt" &&
          ((leftRaw === "Igreja" && rightClean === "de" && nextClean === "deus") ||
            (leftRaw === "Deus" && rightRaw.startsWith("Todo-Poderoso")) ||
            (leftRaw === "PC" && rightRaw.startsWith("Chinês")))) ||
        (spec.code === "nl" &&
          (((leftRaw === "Kerk" || (prevClean === "de" && leftClean === "kerk")) && rightClean === "van" && nextClean === "almachtige") ||
            (leftRaw === "Almachtige" && rightRaw.startsWith("God")) ||
            (leftClean === "gerust" && rightClean === "zijn"))) ||
        (spec.code === "de" &&
          ((leftRaw === "Kirche" && rightClean === "des" && nextClean.startsWith("allmächtigen")) ||
            (leftRaw.startsWith("Allmächtig") && rightRaw.startsWith("Gott")) ||
            (leftRaw.startsWith("Kommunistische") && rightRaw.startsWith("Partei")))) ||
        (spec.code === "pl" &&
          ((/^kości(?:ół|oła|ołowi|ele)$/iu.test(leftClean) && rightRaw === "Boga" && nextRaw.startsWith("Wszechmogąc")) ||
            ((leftRaw === "Bóg" || leftRaw === "Boga") && rightRaw.startsWith("Wszechmogąc")))) ||
        (spec.code === "hu" &&
          ((leftRaw === "Mindenható" && rightRaw.startsWith("Isten")) ||
            (prevClean === "mindenható" && leftRaw === "Isten" && rightRaw.startsWith("Egyház")))) ||
        (spec.code === "bg" &&
          ((leftRaw.startsWith("Църква") && rightClean === "на" && nextRaw.startsWith("Всемогъщ")) ||
            (leftRaw.startsWith("Всемогъщ") && rightRaw.startsWith("Бог")))) ||
        ((spec.code === "sr" || spec.code === "hr") &&
          ((leftRaw.startsWith("Crkv") && rightRaw.startsWith("Svemoguć")) ||
            (leftRaw.startsWith("Svemoguć") && rightRaw.startsWith("Bog"))))
      ) {
        return false;
      }

      // Language-specific clitic & particle bindings discovered in proofreader feedback
      if (spec.code === "es" && isScreenSplit && leftClean === "cuenta" && rightClean === "de" && nextClean === "que") {
        // Never rip "darse cuenta || de que" across two screens
        return false;
      }
      if (spec.code === "nl") {
        // Never strand separable verb particle (op/aan/uit/af/mee) onto next line immediately before a clause starter or punctuation ("me @ op om...", "meteen @ op als...")
        if (
          /^(?:op|aan|uit|af|mee|toe)$/u.test(rightClean) &&
          (/[,;:.?!]$/u.test(rightRaw) || /^(?:om|als|dat|wanneer|zodat|terwijl|omdat|en)$/u.test(nextClean))
        ) {
          return false;
        }
        // Allow Dutch infinitive/copula "zijn@" ("to be", e.g. "mijn hart zal gerust zijn@zolang...") when followed by a clause starter or preceded by modal/adj
        if (
          leftClean === "zijn" &&
          bIdx - prev >= 3 &&
          (prevClean === "gerust" ||
            /^(?:zolang|omdat|doordat|zodat|als|wanneer|toen|terwijl|hoewel|voordat|nadat|dat|maar|want|en|of|voor|zonder|in|op|bij|met)$/u.test(
              rightClean,
            ))
        ) {
          return true;
        }
        // Allow Dutch complementizer "dat@" after a matrix verb/pronoun ("Ik besefte dat@...", "Je moet weten dat@...", "Ik dank God dat@...")
        if (!isScreenSplit && bIdx - prev >= 2 && leftClean === "dat" && prevClean.length >= 2) {
          return true;
        }
        // Allow preposition before long proper name or heavy compound ("van@De Kerk van Almachtige God", "met@de internetverbinding")
        if (
          !isScreenSplit &&
          bIdx - prev >= 2 &&
          /^(?:van|met|over|in|tot|voor)$/u.test(leftClean) &&
          ((/^[A-Z„“"‘']/u.test(rightRaw) && /^[A-Z]/u.test(nextRaw)) ||
            (rightClean === "de" && nextClean.length >= 14) ||
            rightClean.length >= 15)
        ) {
          return true;
        }
      }
      if (spec.code === "hu" && rightClean === "meg") {
        // In Hungarian negative/modal clauses ("nem ismerhetik meg", "nem szabadulhatnak meg"), postposed verbal prefix "meg" must NOT be split from its verb
        for (let u = Math.max(prev, bIdx - 4); u < bIdx; u += 1) {
          const ul = tokens[u].text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
          if (/^(?:nem|ne|sem|se)$/u.test(ul)) return false;
        }
      }
      if (spec.code === "bg") {
        // Bulgarian gerund + reflexive ("страхувайки се") and noun + enclitic possessive ("съпругата ми", "дома си", "отговорностите си")
        if (/(?:йки|ейки|айки)$/u.test(leftClean) && (rightClean === "се" || rightClean === "си")) {
          return false;
        }
        if (
          /^(?:ми|ти|му|си|ѝ)$/u.test(rightClean) &&
          (/[,;:.?!]$/u.test(rightRaw) ||
            bIdx + 1 >= tokens.length ||
            /^(?:и|а|но|или|че|за|от|в|във|на|с|със|към|като|без|преди|след|през)$/u.test(nextClean) ||
            /(?:та|то|те|ът|ят)$/u.test(leftClean))
        ) {
          return false;
        }
      }

      // Allow preposition immediately before a quoted or capitalized book/program/Church title ("volumen uno de@\"La Palabra...\"", "Selamat datang di@Kerajaan Tuhan...")
      if (
        !isScreenSplit &&
        bIdx - prev >= 2 &&
        (/^["«„“‘']/u.test(rightRaw) || (/^\p{Lu}/u.test(rightRaw) && /^\p{Lu}/u.test(nextRaw))) &&
        ((spec.code === "es" && /^(?:de|a|en)$/u.test(leftClean)) ||
          (spec.code === "pt" && /^(?:de|a|em)$/u.test(leftClean)) ||
          (spec.code === "id" && /^(?:di|dari|kepada)$/u.test(leftClean)))
      ) {
        return true;
      }

      if (spec.code === "es") {
        // Protect sacred church name & degree/conjunctive 'que' constructions
        if (
          (leftRaw === "Iglesia" && rightClean === "de") ||
          (leftRaw === "Dios" && rightRaw.startsWith("Todopoderoso"))
        ) {
          return false;
        }
        if (/^(?:muy|tan|menos|solo|sólo|apenas|casi)$/u.test(leftClean)) {
          return false;
        }
        // Protect approximator + numeral/quantifier (e.g. "aproximadamente 60", never "aproximadamente@60")
        if (
          /^(?:aproximadamente|alrededor)$/u.test(leftClean) &&
          (/^\d/u.test(rightClean) ||
            /^(?:de|un|una|unos|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|veinte|treinta|cuarenta|cincuenta|sesenta|cien|mil)$/u.test(
              rightClean,
            ))
        ) {
          return false;
        }
        if (leftClean === "más") {
          // Post-verbal or degree-modified "más" (e.g. "entender aún más @ las actitudes...", "mucho más @ en...")
          // is a complete adverbial unit whenever preceded by aún/mucho/nada/todavía or followed by a determiner, PP, or clause starter
          // (in Spanish, "más" NEVER pre-modifies a definite/possessive determiner like "las/los/el/la/mi/su").
          if (
            bIdx - prev >= 2 &&
            (/^(?:y|e|o|u|ni|pero|sino|porque|cuando|aunque|mientras|para|sin|a|con|por|en|sobre|entre|hasta|desde|el|la|los|las|un|una|unos|unas|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras|este|esta|estos|estas|ese|esa|esos|esas)$/u.test(
              rightClean,
            ) ||
              (/^(?:aún|todavía|mucho|nada|nunca|jamás)$/u.test(prevClean) &&
                !/^(?:de|que)$/u.test(rightClean)))
          ) {
            return true;
          }
          return false;
        }
        if (
          rightClean === "que" &&
          ((prevClean === "lo" && leftClean.length >= 3) ||
            (prev2Clean === "lo" && /^(?:más|menos|tan|muy)$/u.test(prevClean)) ||
            ((prevClean === "cada" || prevClean === "una") && leftClean === "vez") ||
            (prevClean === "a" && leftClean === "medida") ||
            (prevClean === "al" && leftClean === "igual"))
        ) {
          return false;
        }
      }

      if (spec.code === "es") {
        // Demonstrative pronoun before preposition, conjunction, or approximator+numeral (e.g. "como esta @ en el futuro", "algunos de esos @ aproximadamente 60")
        if (
          bIdx - prev >= 2 &&
          /^(?:este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas)$/u.test(leftClean) &&
          (profile.clauseStarters.has(rightClean) ||
            /^(?:en|de|a|por|para|con|sin|sobre|entre|aproximadamente|alrededor|casi)$/u.test(rightClean))
        ) {
          return true;
        }
        // Existential "había" (main verb "there was", not auxiliary + participle) before preposition or determiner ("lo que había @ en mi corazón")
        if (
          bIdx - prev >= 3 &&
          /^(?:había|habían|hubiera|haya)$/u.test(leftClean) &&
          /^(?:en|de|con|por|para|sin|sobre|entre|el|la|los|las|un|una|unos|unas|ningún|ninguna|muchos|muchas)$/u.test(
            rightClean,
          )
        ) {
          return true;
        }
        // Finite copula/locative ser/estar after >=2 tokens before heavy predicate, pronoun ("lo que..."), NP determiner, PP, or complementizer
        if (
          bIdx - prev >= 2 &&
          /^(?:es|son|era|eran|fue|fueron|está|están|estaba|estaban)$/u.test(leftClean) &&
          (rightClean === "dispuestos" ||
            /^(?:que|porque|como|lo|todo|algo|nada|alguien|nadie|el|la|los|las|un|una|unos|unas|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras|este|esta|estos|estas|ese|esa|en|de|con|por|para|sin|sobre|entre|bajo)$/u.test(
              rightClean,
            ))
        ) {
          return true;
        }
      }
      if (spec.code === "id" && leftClean === "bahwa" && prevClean.length >= 2) {
        return true;
      }
      if (
        spec.code === "id" &&
        !isScreenSplit &&
        bIdx - prev >= 2 &&
        ((/^(?:dari|dengan|sebagai)$/u.test(leftClean) && prevClean.length >= 3) ||
          (leftClean === "dan" && (rightClean.length >= 10 || nextClean === "yang")))
      ) {
        // Allow Indonesian balanced verb+preposition / conjunction splits ("terbebas dari@...", "berbatasan dengan@...", "melayani sebagai@...", "tunduk dan@mempersembahkan...")
        return true;
      }
      if (profile.nonFinalWords.has(leftClean)) return false;
      // Enclitic particles / postpositions in nonInitialWords are never capitalized mid-sentence (guards proper surname "Li Dženg" against Serbian enclitic "li"!)
      const rightStrippedCase = rightRaw.replace(/^[^\p{L}\p{N}]+/gu, "");
      if (profile.nonInitialWords.has(rightClean) && !/^\p{Lu}/u.test(rightStrippedCase)) {
        return false;
      }
      if (spec.code === "id") {
        if (
          /^(?:di|ke|dari)$/u.test(prevClean) &&
          /^(?:dalam|luar|atas|bawah|depan|belakang|samping|antara|tengah|hadapan|sekitar|balik)$/u.test(leftClean)
        ) {
          return false;
        }
        if (
          (leftRaw === "Gereja" && rightRaw === "Tuhan") ||
          (leftRaw === "Tuhan" && rightRaw === "Yang") ||
          (leftRaw === "Yang" && rightRaw.startsWith("Mahakuasa")) ||
          (leftClean === "nyanyikan" && rightClean === "bersama")
        ) {
          return false;
        }
      }
      return true;
    };

    if (!checkBoundary(at, false)) return false;
    if (end < tokens.length && !checkBoundary(end, true)) return false;
    prev = end;
  }
  void prev;
  return true;
}

export interface PlanConfidenceReport {
  margin: number;
  isAmbiguous: boolean;
  reasons: string[];
}

/**
 * Estimates whether Scheme B's deterministic plan is high-confidence or genuinely ambiguous
 * so Quality-First Agent routing can focus human-like semantic attention on competing candidates,
 * multi-screen splits, 74..91 screen-count borderlines, and 47..49 edge cases.
 */
export function computePlanConfidence(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
  rowCtx: RowBreakContext,
  detFinal: ProcessedSubtitleRow,
  candidateCount: number,
): PlanConfidenceReport {
  const n = tokens.length;
  const fullText = renderTokenSlice(tokens, 0, n, null, measurer.spec);
  const totalLen = measurer.measure(fullText);
  const reasons: string[] = [];

  if (detFinal.screens.length >= 2) {
    reasons.push("multi_screen");
  }
  if (totalLen >= 74 && totalLen <= 91 && candidateCount >= 2) {
    reasons.push("screen_split_borderline");
  }
  if (
    detFinal.screens.some(
      (sc) =>
        Math.max(sc.measuredBeforeAt ?? sc.measuredTotal, sc.measuredAfterAt ?? 0) >
        measurer.singleLimit,
    )
  ) {
    reasons.push("soft_limit_47_49");
  }
  if (detFinal.reviewNote || detFinal.status === "soft_kept_single") {
    reasons.push("review_or_soft_kept");
  }
  if (findIndependentSentenceSplits(tokens, measurer).length > 0) {
    reasons.push("two_sentences");
  }

  // Measure Top-1 vs Top-2 syntactic split margin on 1-screen breaks using POS/lexical/length cues
  let margin = 99;
  if (detFinal.screens.length === 1 && detFinal.screens[0]?.hasAt && n >= 3) {
    const profile = getLanguageGrammarProfile(measurer.spec.code);
    const candScores: number[] = [];
    for (let k = 1; k < n; k += 1) {
      const cand = renderTokenSlice(tokens, 0, n, k, measurer.spec);
      const atPos = cand.indexOf("@");
      const mL = measurer.measure(cand.slice(0, atPos));
      const mR = measurer.measure(cand.slice(atPos + 1));
      const ratio = mR > 0 ? mL / mR : 99;
      if (
        Math.max(mL, mR) <= measurer.softNoBreakLimit &&
        Math.min(mL, mR) >= 14 &&
        ratio >= 0.3 &&
        ratio <= 3.25
      ) {
        const leftClean = tokens[k - 1].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
        const prevClean = k >= 2 ? tokens[k - 2].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() : "";
        const hasPunct = /[,;:.?!\u2014\u2013]$/u.test(tokens[k - 1].text.trim().replace(/["”»’')]+$/u, ""));
        const isCompQue = leftClean === "que" && prevClean.length >= 2 && prevClean !== "lo";
        if (!hasPunct && !isCompQue && profile.nonFinalWords.has(leftClean)) continue;
        let sc = hasPunct ? 48 : 0;
        sc += scoreCorpusBoundary(tokens, k, measurer.spec.code);
        sc -= Math.abs(mL - mR) * 0.25;
        if (Math.max(mL, mR) > measurer.singleLimit) sc -= 30;
        candScores.push(sc);
      }
    }
    candScores.sort((a, b) => b - a);
    if (candScores.length >= 2) {
      margin = Math.round((candScores[0] - candScores[1]) * 10) / 10;
    } else if (candScores.length === 1) {
      margin = 50;
    }
  }

  if (detFinal.screens.length === 1 && candidateCount >= 2 && margin < 28) {
    reasons.push(`close_competitor(${margin})`);
  }
  void rowCtx;

  return {
    margin,
    isAmbiguous: reasons.length > 0,
    reasons,
  };
}

export interface ExportAgentReviewOptions {
  mode?: "all" | "ambiguous";
}

/**
 * Exports breakable (> singleLimit) dialogue rows with cross-column context and Scheme B syntactic candidates
 * so the Agent (or isolated subagents) can perform direct semantic review without needing GEMINI_API_KEY.
 */
export function exportAgentReviewTasks(
  sheet: ImportedSubtitleSheet,
  langSpec: LineBreakLanguageSpec,
  options?: ExportAgentReviewOptions,
): AgentReviewTaskItem[] {
  const mode = options?.mode ?? "all";
  const measurer = createSubtitleMeasurer(langSpec);
  const colMap = sheet.columnMap;
  const tasks: AgentReviewTaskItem[] = [];

  for (const row of sheet.rows) {
    const category = classifySubtitleRow(row, colMap, measurer);
    if (category !== "needs_break") continue;

    const rawTarget = row.rawCells[colMap.targetCol] ?? "";
    const clean = normalizeSourceSubtitle(rawTarget, langSpec);
    const tokens = tokenizeSubtitle(clean, langSpec);
    if (tokens.length < 2) continue;

    const line =
      colMap.lineCol >= 0
        ? (row.rawCells[colMap.lineCol] ?? "").trim().replace(/\.0$/u, "")
        : String(row.rowIndex + 1);
    const chinese = colMap.chineseCol >= 0 ? (row.rawCells[colMap.chineseCol] ?? "").trim() : "";
    const english = colMap.englishCol >= 0 ? (row.rawCells[colMap.englishCol] ?? "").trim() : "";
    const role = colMap.characterCol >= 0 ? (row.rawCells[colMap.characterCol] ?? "").trim() : "";
    const rowCtx = buildRowBreakContext({
      inTime: colMap.inTimeCol >= 0 ? row.rawCells[colMap.inTimeCol] : undefined,
      outTime: colMap.outTimeCol >= 0 ? row.rawCells[colMap.outTimeCol] : undefined,
      chineseRef: chinese,
      englishRef: english,
      role,
    });

    const detPlan = solveOptimalBreakDeterministic(tokens, measurer, rowCtx);
    const detFinal = evaluateAndFinalizePlan(row.rowIndex, category, tokens, detPlan, measurer, false);
    const schemeBScreens = detFinal.screens.map((s) => s.text);

    const rawCands = generateTopBreakCandidates(tokens, measurer, rowCtx);
    const candidates: AgentCandidateView[] = rawCands.map((c) => {
      const scs = planToScreens(tokens, c.plan, langSpec);
      return {
        label: c.label,
        screens: scs,
        metrics: formatScreenMetrics(scs, measurer),
      };
    });

    if (mode === "ambiguous") {
      const conf = computePlanConfidence(tokens, measurer, rowCtx, detFinal, candidates.length);
      if (!conf.isAmbiguous) continue;
    }

    tasks.push({
      rowIndex: row.rowIndex,
      line,
      durationSec: Number((rowCtx.durationSec ?? 0).toFixed(2)),
      role: role.replace(/\s+/g, " "),
      chinese,
      english,
      rawText: clean,
      totalLen: measurer.measure(clean),
      schemeBScreens,
      schemeBMetrics: formatScreenMetrics(schemeBScreens, measurer),
      candidates,
    });
  }

  return tasks;
}

/**
 * Applies validated Agent semantic overrides on top of Scheme B and returns a full SubtitleLineBreakRun
 * ready for `buildLineBreakResultXlsx`.
 */
export function buildAgentReviewedRun(
  sheet: ImportedSubtitleSheet,
  langSpec: LineBreakLanguageSpec,
  overrides: AgentReviewOverride[],
): { run: SubtitleLineBreakRun; appliedCount: number; rejectedCount: number } {
  const measurer = createSubtitleMeasurer(langSpec);
  const colMap = sheet.columnMap;
  const overrideMap = new Map<number, string[]>();
  for (const ov of overrides) {
    if (ov && typeof ov.rowIndex === "number" && Array.isArray(ov.screens)) {
      overrideMap.set(ov.rowIndex, ov.screens);
    }
  }

  let appliedCount = 0;
  let rejectedCount = 0;
  const results: ProcessedSubtitleRow[] = new Array(sheet.rows.length);

  for (const row of sheet.rows) {
    const category = classifySubtitleRow(row, colMap, measurer);
    const rawTarget = row.rawCells[colMap.targetCol] ?? "";

    if (category === "skip_green") {
      const m = measurer.analyzeScreen(rawTarget.trim());
      results[row.rowIndex] = {
        sourceRowIndex: row.rowIndex,
        category,
        status: "skip_green",
        usedAi: false,
        screens: [{ ...m, exceedsSingleLimit: false, ratioOutOfBounds: false }],
        reason: "高亮绿底免断行",
        reviewNote: "",
      };
      continue;
    }

    if (category === "skip_empty") {
      results[row.rowIndex] = {
        sourceRowIndex: row.rowIndex,
        category,
        status: "untouched",
        usedAi: false,
        screens: [measurer.analyzeScreen("")],
        reason: "空行跳过",
        reviewNote: "",
      };
      continue;
    }

    if (category === "skip_title_graphic") {
      const m = measurer.analyzeScreen(rawTarget.trim());
      results[row.rowIndex] = {
        sourceRowIndex: row.rowIndex,
        category,
        status: "review_warning",
        usedAi: false,
        screens: [{ ...m, exceedsSingleLimit: false, ratioOutOfBounds: false }],
        reason: "疑似标题/多行图解未断行",
        reviewNote: "疑似标题/多行图解未断行，请核对",
      };
      continue;
    }

    const clean = normalizeSourceSubtitle(rawTarget, langSpec);
    if (category === "short_keep") {
      results[row.rowIndex] = {
        sourceRowIndex: row.rowIndex,
        category,
        status: "untouched",
        usedAi: false,
        screens: [measurer.analyzeScreen(clean)],
        reason: `≤ ${measurer.singleLimit} 不断行`,
        reviewNote: "",
      };
      continue;
    }

    const tokens = tokenizeSubtitle(clean, langSpec);
    const isCitation = category === "citation_same_screen";
    const chineseRef = colMap.chineseCol >= 0 ? (row.rawCells[colMap.chineseCol] ?? "").trim() : "";
    const englishRef = colMap.englishCol >= 0 ? (row.rawCells[colMap.englishCol] ?? "").trim() : "";
    const rowCtx = buildRowBreakContext({
      inTime: colMap.inTimeCol >= 0 ? row.rawCells[colMap.inTimeCol] : undefined,
      outTime: colMap.outTimeCol >= 0 ? row.rawCells[colMap.outTimeCol] : undefined,
      chineseRef,
      englishRef,
      role: colMap.characterCol >= 0 ? row.rawCells[colMap.characterCol] : undefined,
    });

    const ovScreens = !isCitation ? overrideMap.get(row.rowIndex) : undefined;
    const detPlan = isCitation
      ? solveCitationSameScreen(tokens, measurer)
      : solveOptimalBreakDeterministic(tokens, measurer, rowCtx);
    const detFinal = evaluateAndFinalizePlan(row.rowIndex, category, tokens, detPlan, measurer, false);

    if (ovScreens) {
      const parsedPlan = parseBrokenScreensToPlan(tokens, ovScreens, langSpec);
      // Preserve 47..48 soft-kept single lines and balanced (>=19 char) comma breaks against over-eager micro-edits
      const brokeSoftSingle48 =
        detFinal.status === "soft_kept_single" &&
        measurer.measure(clean) <= measurer.singleLimit + 2 &&
        ovScreens.length === 1 &&
        ovScreens[0].includes("@");
      const detSc0 = detFinal.screens[0];
      const abandonedBalancedComma =
        detFinal.screens.length === 1 &&
        ovScreens.length === 1 &&
        Boolean(detSc0?.hasAt) &&
        (detSc0?.measuredBeforeAt ?? 0) >= 19 &&
        (detSc0?.measuredAfterAt ?? 0) <= measurer.softNoBreakLimit &&
        /,\s*@/u.test(detSc0?.text ?? "") &&
        !/,\s*@/u.test(ovScreens[0] ?? "");

      if (
        !brokeSoftSingle48 &&
        !abandonedBalancedComma &&
        parsedPlan &&
        isAgentOverrideSafe(tokens, parsedPlan, ovScreens, measurer)
      ) {
        const screens = ovScreens.map((sc) => measurer.analyzeScreen(sc.trim()));
        const fullM = measurer.measure(clean);
        const isSoftSingle = screens.length === 1 && !screens[0]?.hasAt && fullM > measurer.singleLimit;
        const isCompactDouble = screens.length === 1 && Boolean(screens[0]?.hasAt) && fullM > measurer.doubleLimit;
        const reviewNote = buildReviewNote(screens, measurer, fullM, isSoftSingle, isCompactDouble);
        results[row.rowIndex] = {
          sourceRowIndex: row.rowIndex,
          category,
          status:
            isSoftSingle
              ? "soft_kept_single"
              : isCompactDouble
                ? "compact_kept_double"
                : screens.length > 1
                  ? "split_multi_screen"
                  : "broken_same_screen",
          usedAi: true,
          screens,
          reason: "Agent 语义精修定稿",
          reviewNote,
        };
        appliedCount += 1;
        continue;
      }
      rejectedCount += 1;
    }

    results[row.rowIndex] = detFinal;
  }

  return {
    run: summarizeRun(sheet.sheetName, langSpec, results),
    appliedCount,
    rejectedCount,
  };
}
