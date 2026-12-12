import { analyzeSpanishWord } from "./es-syntax";
import { getLanguageGrammarProfile } from "./language-profiles";
import esCorpusModelJson from "./models/es-corpus-model.json";
import type { SubtitleToken } from "./tokenizer";
import type { LineBreakLanguageSpec } from "./types";

export interface ScreenSplitPriorEntry {
  total: number;
  twoPlus: number;
  prob: number;
}

export interface CorpusBreakModel {
  langCode: string;
  trainedEpisodes: number;
  trainedLines: number;
  baseNoPunctRate: number;
  basePunctRate: number;
  posPairWeights: Record<string, number>;
  posTriLeftWeights: Record<string, number>;
  posTriRightWeights: Record<string, number>;
  leftWordWeights: Record<string, number>;
  rightWordWeights: Record<string, number>;
  wordPairWeights: Record<string, number>;
  screenSplitPriors: Record<string, ScreenSplitPriorEntry>;
  boilerplatePlans: Record<string, string[]>;
}

const ES_DETERMINER_SET = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas",
  "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas",
  "aquel", "aquella", "aquellos", "aquellas",
  "mi", "tu", "su", "mis", "tus", "sus", "nuestro", "nuestra", "nuestros", "nuestras",
  "vuestro", "vuestra", "todo", "toda", "todos", "todas",
  "mucho", "mucha", "muchos", "muchas", "poco", "poca", "pocos", "pocas",
  "otro", "otra", "otros", "otras", "cada", "algún", "alguna", "algunos", "algunas",
  "ningún", "ninguna", "varios", "varias", "cualquier", "cierto", "cierta", "ciertos", "ciertas",
  "ambos", "ambas", "tal", "tales",
]);

const ES_PREP_SET = new Set([
  "de", "del", "a", "al", "en", "por", "para", "con", "sin", "sobre", "tras",
  "ante", "bajo", "contra", "desde", "durante", "entre", "hacia", "hasta", "mediante", "según",
]);

const ES_COORD_CONJ_SET = new Set(["y", "e", "o", "u", "ni", "pero", "sino", "mas"]);

const ES_SUB_CONJ_SET = new Set([
  "cuando", "mientras", "donde", "dónde", "porque", "pues", "aunque", "si", "como",
  "apenas", "quien", "quienes", "cual", "cuales", "cuál", "cuáles", "cuyo", "cuya",
]);

const ES_CLITIC_SET = new Set(["me", "te", "se", "nos", "os", "le", "les", "lo", "la", "los", "las"]);

const ES_NEG_FOCUS_SET = new Set([
  "no", "nunca", "jamás", "tampoco", "también", "solo", "sólo", "casi", "incluso", "siempre", "ya", "aún", "todavía",
]);

const ES_DEGREE_ADV_SET = new Set([
  "muy", "tan", "más", "menos", "bastante", "demasiado", "sumamente", "totalmente",
  "perfectamente", "realmente", "verdaderamente", "completamente", "absolutamente", "muy",
]);

const ES_NUM_WORD_SET = new Set([
  "uno", "una", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez",
  "once", "doce", "quince", "veinte", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta",
  "ochenta", "noventa", "cien", "cientos", "mil", "miles", "primer", "primero", "primera",
  "segundo", "segunda", "tercer", "tercero", "tercera", "último", "última",
]);

const ES_FINITE_COMMON_SET = new Set([
  "es", "son", "era", "eran", "fue", "fueron", "sea", "sean", "será", "serán",
  "está", "están", "estaba", "estaban", "estuvo", "estuvieron", "ha", "han", "he", "has", "hemos",
  "había", "habían", "hubo", "haya", "hay", "tiene", "tienen", "tenía", "tenían", "tuvo", "tuvieron",
  "puede", "pueden", "podía", "podían", "pudo", "quiere", "quieren", "quería", "querían", "quiso",
  "debe", "deben", "debía", "hace", "hacen", "hacía", "hacían", "hizo", "hicieron",
  "dice", "dicen", "decía", "decían", "dijo", "dijeron", "sabe", "saben", "sabía", "sabían", "supo",
  "ve", "ven", "veía", "veían", "vio", "vieron", "cree", "creen", "creía", "creían", "creyó",
  "piensa", "piensan", "pensaba", "pensó", "siente", "sienten", "sentía", "sintió",
  "va", "van", "iba", "iban", "fui", "viene", "vienen", "venía", "vino", "vinieron",
  "da", "dan", "daba", "dio", "dieron", "pone", "ponen", "puso", "sigue", "siguen", "siguió",
  "deja", "dejan", "dejó", "dejaron", "empieza", "empiezan", "empezó", "comienza", "comenzó",
  "llega", "llegan", "llegó", "llegaron", "vuelve", "vuelven", "volvió", "parece", "parecían",
]);

export function cleanCorpusToken(raw: string): string {
  return raw.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
}

export function getSpanishPosTag(
  tokens: SubtitleToken[],
  idx: number,
  side: "left" | "right",
): string {
  const raw = tokens[idx]?.text.trim() ?? "";
  const strippedRight = raw.replace(/["”»’')\]」』）]+$/u, "");
  const clean = cleanCorpusToken(raw);
  const prevClean = idx > 0 ? cleanCorpusToken(tokens[idx - 1].text) : "";

  if (side === "left") {
    if (/[.?!]$/u.test(strippedRight) && !/^(?:Sr|Sra|Dr|Dra|Vol|Ep|pág|núm)\.$/iu.test(strippedRight)) {
      return "PUNCT_END";
    }
    if (/[,，、]$/u.test(strippedRight)) return "PUNCT_COMMA";
    if (/[;:—–]$/u.test(strippedRight)) return "PUNCT_SEMI";
    if (/["”»’')]$/u.test(raw)) return "PUNCT_CLOSE_Q";
  } else {
    if (/^[¿¡"«“']/u.test(raw)) return "OPEN_QUOTE_Q";
  }

  if (!clean) return "OTHER";
  if (clean === "que" || clean === "qué") return "QUE";
  if (ES_COORD_CONJ_SET.has(clean)) return "CONJ_COORD";
  if (ES_SUB_CONJ_SET.has(clean)) return "CONJ_SUB";
  if (ES_PREP_SET.has(clean)) return "PREP";
  if (ES_CLITIC_SET.has(clean) && !ES_PREP_SET.has(prevClean) && !/^(?:el|la|los|las)$/u.test(clean)) {
    return "CLITIC";
  }
  if (ES_DETERMINER_SET.has(clean)) return "DET";
  if (ES_NEG_FOCUS_SET.has(clean)) return "NEG_ADV";
  if (ES_DEGREE_ADV_SET.has(clean) || (clean.endsWith("mente") && clean.length >= 7)) return "ADV_DEG";
  if (/^\d+([.,/]\d+)?$/u.test(clean) || ES_NUM_WORD_SET.has(clean)) return "NUM";

  const morph = analyzeSpanishWord(raw);
  if (morph.periphrasticLemma !== null) return "AUX_MODAL";
  if (morph.isInfinitive) return "VERB_INF";
  if (morph.isGerund) return "VERB_GER";
  if (morph.isParticiple) return "VERB_PART";
  if (
    !ES_DETERMINER_SET.has(prevClean) &&
    (ES_FINITE_COMMON_SET.has(clean) ||
      /(?:aba|aban|ía|ían|aron|ieron|uyeron|ará|arán|erá|erán|irá|irán|aría|arían|ería|erían|iría|irían|ábamos|íamos)$/u.test(clean) ||
      (clean.length >= 5 && /(?:ió|ó)$/u.test(clean) && !/(?:ción|sión|xión|gión)$/u.test(clean)))
  ) {
    return "VERB_FIN";
  }
  if (idx > 0 && /^\p{Lu}/u.test(raw.replace(/^["«“'¿¡(]+/u, ""))) {
    return "CAP_PROPER";
  }
  return "CONTENT";
}

function getGenericPosTag(
  tokens: SubtitleToken[],
  idx: number,
  side: "left" | "right",
  langCode: string,
): string {
  const raw = tokens[idx]?.text.trim() ?? "";
  const strippedRight = raw.replace(/["”»’')\]」』）]+$/u, "");
  const clean = cleanCorpusToken(raw);
  const profile = getLanguageGrammarProfile(langCode);

  if (side === "left") {
    if (/[.?!。！？]$/u.test(strippedRight)) return "PUNCT_END";
    if (/[,，、]$/u.test(strippedRight)) return "PUNCT_COMMA";
    if (/[;:—–]$/u.test(strippedRight)) return "PUNCT_SEMI";
  } else if (/^[¿¡"«“']/u.test(raw)) {
    return "OPEN_QUOTE_Q";
  }

  if (!clean) return "OTHER";
  if (profile.bareConjBeforeComma.has(clean)) return "CONJ_COORD";
  if (profile.clauseStarters.has(clean)) return "CONJ_SUB";
  if (profile.nonFinalWords.has(clean)) return "FUNC_NF";
  if (profile.nonInitialWords.has(clean)) return "FUNC_NI";
  if (/^\d+([.,/]\d+)?$/u.test(clean)) return "NUM";
  if (idx > 0 && /^\p{Lu}/u.test(raw.replace(/^["«“'¿¡(]+/u, ""))) return "CAP_PROPER";
  return "CONTENT";
}

export function getTokenPosTag(
  tokens: SubtitleToken[],
  idx: number,
  side: "left" | "right",
  langCode: string,
): string {
  if (langCode === "es") return getSpanishPosTag(tokens, idx, side);
  return getGenericPosTag(tokens, idx, side, langCode);
}

const MODEL_CACHE = new Map<string, CorpusBreakModel | null>();

const BUILTIN_CORPUS_MODELS: Record<string, CorpusBreakModel> = {
  es: esCorpusModelJson as unknown as CorpusBreakModel,
};

export function clearCorpusModelCache(): void {
  MODEL_CACHE.clear();
}

export function loadCorpusModel(langCode: string): CorpusBreakModel | null {
  if (typeof process !== "undefined" && process.env?.DISABLE_CORPUS_MODEL === "1") {
    return null;
  }
  if (MODEL_CACHE.has(langCode)) {
    return MODEL_CACHE.get(langCode) ?? null;
  }
  const builtin = BUILTIN_CORPUS_MODELS[langCode] ?? null;
  MODEL_CACHE.set(langCode, builtin);
  return builtin;
}

/**
 * Scores a candidate token split position using the regularized, language-isolated corpus model.
 * Combines syntactic POS bi-grams/tri-grams with high-support structural lexical pairs.
 */
export function scoreCorpusBoundary(
  tokens: SubtitleToken[],
  splitIdx: number,
  langCode: string,
): number {
  if (splitIdx <= 0 || splitIdx >= tokens.length) return 0;
  const model = loadCorpusModel(langCode);
  if (!model) return 0;

  const leftTag = getTokenPosTag(tokens, splitIdx - 1, "left", langCode);
  const rightTag = getTokenPosTag(tokens, splitIdx, "right", langCode);
  const prevTag = splitIdx >= 2 ? getTokenPosTag(tokens, splitIdx - 2, "left", langCode) : "BOS";
  const nextTag = splitIdx + 1 < tokens.length ? getTokenPosTag(tokens, splitIdx + 1, "right", langCode) : "EOS";

  let score = 0;
  score += model.posPairWeights[`${leftTag}|${rightTag}`] ?? 0;
  score += model.posTriLeftWeights[`${prevTag}+${leftTag}|${rightTag}`] ?? 0;
  score += model.posTriRightWeights[`${leftTag}|${rightTag}+${nextTag}`] ?? 0;

  // For unpunctuated or structural boundaries, add bounded lexical refinement from closed/common structural words
  const isPunctLeft = leftTag === "PUNCT_COMMA" || leftTag === "PUNCT_SEMI" || leftTag === "PUNCT_END";
  if (!isPunctLeft) {
    const lClean = cleanCorpusToken(tokens[splitIdx - 1].text);
    const rClean = cleanCorpusToken(tokens[splitIdx].text);
    const pairKey = `${lClean}|${rClean}`;
    score += model.wordPairWeights[pairKey] ?? 0;
    score += (model.leftWordWeights[lClean] ?? 0) * 0.65;
    score += (model.rightWordWeights[rClean] ?? 0) * 0.65;
  }

  return Math.max(-32, Math.min(32, Math.round(score * 10) / 10));
}

export function getScreenLenBucket(totalM: number): string | null {
  if (totalM >= 70 && totalM <= 74) return "70-74";
  if (totalM >= 75 && totalM <= 79) return "75-79";
  if (totalM >= 80 && totalM <= 84) return "80-84";
  if (totalM >= 85 && totalM <= 89) return "85-89";
  if (totalM >= 90 && totalM <= 94) return "90-94";
  return null;
}

export function getDurationBucket(durationSec: number | undefined): string {
  const d = durationSec ?? 0;
  if (d <= 0) return "unk";
  if (d < 3.8) return "fast";
  if (d < 5.0) return "mid";
  return "slow";
}

export function getEmpiricalTwoScreenPrior(opts: {
  langCode: string;
  totalM: number;
  hasComma: boolean;
  durationSec?: number;
  zhMidClauses?: number;
}): ScreenSplitPriorEntry | null {
  const model = loadCorpusModel(opts.langCode);
  if (!model) return null;
  const lenB = getScreenLenBucket(opts.totalM);
  if (!lenB) return null;
  const durB = getDurationBucket(opts.durationSec);
  const zhB = (opts.zhMidClauses ?? 0) >= 1 ? 1 : 0;
  const commaB = opts.hasComma ? 1 : 0;
  const key = `${lenB}|${commaB}|${durB}|${zhB}`;
  const exact = model.screenSplitPriors[key];
  if (exact && exact.total >= 15) return exact;
  // Backoff without duration bucket
  const backoff = model.screenSplitPriors[`${lenB}|${commaB}|all|${zhB}`];
  return backoff && backoff.total >= 20 ? backoff : null;
}

export function lookupBoilerplateScreens(
  cleanText: string,
  spec: LineBreakLanguageSpec,
): string[] | null {
  const model = loadCorpusModel(spec.code);
  if (!model) return null;
  const key = cleanText.replace(/\s+/g, " ").trim();
  return model.boilerplatePlans[key] ?? null;
}
