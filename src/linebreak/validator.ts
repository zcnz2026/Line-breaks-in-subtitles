import {
  lookupBoilerplateScreens,
  scoreCorpusBoundary,
} from "./corpus-model";
import {
  buildRowBreakContext,
  hasSpanishVerbalNucleus,
  type RowBreakContext,
  scoreSpanishConstituencyBreak,
} from "./es-syntax";
import {
  getLanguageGrammarProfile,
  type LanguageFamilyId,
  type LanguageGrammarProfile,
} from "./language-profiles";
import type { SubtitleMeasurer } from "./measurer";
import {
  isGreenFillRgb,
  normalizeSourceSubtitle,
  renderTokenSlice,
  type SubtitleToken,
  tokenizeSubtitle,
} from "./tokenizer";
import type {
  BreakOutcomeStatus,
  ImportedSubtitleRow,
  LineBreakLanguageSpec,
  ProcessedSubtitleRow,
  SubtitleRowCategory,
  SubtitleSheetColumnMap,
} from "./types";

export {
  buildRowBreakContext,
  getLanguageGrammarProfile,
  isGreenFillRgb,
  type LanguageFamilyId,
  type LanguageGrammarProfile,
  normalizeSourceSubtitle,
  renderTokenSlice,
  type RowBreakContext,
  type SubtitleToken,
  tokenizeSubtitle,
};

export interface IndexBreakPlan {
  /** End-exclusive token indices for each screen, e.g. [7, 14] for 2 screens over 14 tokens */
  screenEnds: number[];
  /** Optional token split index (within full token array) for '@' inside each screen, or null */
  atSplits: Array<number | null>;
  compactSameScreen?: boolean;
}

export function classifySubtitleRow(
  row: ImportedSubtitleRow,
  colMap: SubtitleSheetColumnMap,
  measurer: SubtitleMeasurer,
): SubtitleRowCategory {
  const rawTarget = (row.rawCells[colMap.targetCol] ?? "").trim();
  if (!rawTarget) return "skip_empty";

  const role = (row.rawCells[colMap.characterCol] ?? "").trim();
  const citation = colMap.citationCol >= 0 ? (row.rawCells[colMap.citationCol] ?? "").trim() : "";

  // Subtitle (摘自出处行, regardless of green/white cell fill): keep 1 screen + 1 '@'
  if (citation === "摘自" || /^subtitle$/i.test(role)) {
    return "citation_same_screen";
  }

  // Rows explicitly marked "不出字幕" without timecodes stay untouched without false title warnings
  const inTime = colMap.inTimeCol >= 0 ? (row.rawCells[colMap.inTimeCol] ?? "").replace(/\//g, "").trim() : "";
  const outTime = colMap.outTimeCol >= 0 ? (row.rawCells[colMap.outTimeCol] ?? "").replace(/\//g, "").trim() : "";
  const markedNoSub = row.rawCells.some((c, idx) => idx !== colMap.targetCol && /不出字幕/u.test(c ?? ""));
  if (markedNoSub && !inTime && !outTime) {
    return "skip_green";
  }

  const clean = normalizeSourceSubtitle(rawTarget, measurer.spec);
  const measured = measurer.measure(clean);

  // Non-green Title I/II/III or Caption graphic cards (even with Host/Caption dual role in CSV) should not be broken
  if (measured > measurer.singleLimit && /\b(?:title|caption)\b/i.test(role)) {
    return "skip_title_graphic";
  }

  if (measurer.spec.isJapanese && clean.slice(0, -1).includes("。") && measured >= 12) {
    return "needs_break";
  }

  if (measured <= measurer.singleLimit) {
    return "short_keep";
  }
  return "needs_break";
}

const ABBREV_RE =
  /(?<!\p{L})(?:Vol|Vols|Ep|Mr|Mrs|Ms|Dr|Dra|Sr|Sra|Srta|Prof|St|No|Nr|Abs|Mio|Mrd|EE|pág|págs|núm|vs|etc|cap|art|n|г|год|чл|ал|т|св|ул|бр|стр|cca|npr|itd|tj|tzv|bzw|usw|ca|ok|itp|tys|mln|Եբր|Ծն|Մատթ|Հովհ|Հայտ|ა\.შ)\.\s*$/iu;

function isOrdinalNumberDot(leftWordRaw: string, rightWordRaw: string, spec: LineBreakLanguageSpec): boolean {
  const leftStripped = leftWordRaw.trim().replace(/[\s"”»“‘’')\]」』）]+$/u, "");
  if (!/\d\.$/u.test(leftStripped)) return false;
  const rightStripped = (rightWordRaw || "").trim().replace(/^[\s"“«„‚‘'([（]+/u, "");
  if (!rightStripped) return false;
  // A lowercase word after "2025." / "10." (e.g. "godine", "decembra", "oktobra", "roku", "éves") is ALWAYS an ordinal continuation, never a new sentence!
  if (/^\p{Ll}/u.test(rightStripped)) return true;
  // German/Central-European capitalized month/noun after ordinal date ("10. Oktober", "1. Januar", "20. Jahrhundert")
  if (
    (spec.code === "de" || spec.code === "sr" || spec.code === "hr" || spec.code === "hu" || spec.code === "sk") &&
    /^(?:Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember|Jänner|Jahrhundert)\b/u.test(
      rightStripped,
    )
  ) {
    return true;
  }
  return false;
}

export function findIndependentSentenceSplits(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
): number[] {
  const endChars = measurer.spec.sentenceEndChars;
  if (tokens.length < 2) return [];
  const splits: number[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const prevText = tokens[i - 1].text.trim();
    const nextText = tokens[i].text.trim();
    const isThaiDoubleSpace = measurer.spec.code === "th" && tokens[i - 1].sepAfter.length >= 2;

    if (!isThaiDoubleSpace) {
      if (endChars.length === 0) continue;
      if (ABBREV_RE.test(`${prevText} `)) continue;
      if (isOrdinalNumberDot(prevText, nextText, measurer.spec)) continue;
      // Strip closing quotes/brackets & inner spaces before spaced guillemets (e.g. Haitian Creole `vivan! »`, Georgian/Lithuanian `...!“` / `...‘.“`)
      const stripped = prevText.replace(/[\s"”»“‘’')\]」』）]+$/u, "");
      const endsSentence = endChars.some((ch) => ch && stripped.endsWith(ch));
      if (!endsSentence) continue;
    }

    const leftStr = renderTokenSlice(tokens, 0, i, null, measurer.spec);
    const rightStr = renderTokenSlice(tokens, i, tokens.length, null, measurer.spec);
    const minFrag = measurer.spec.code === "es" ? 14 : 8;
    if (measurer.measure(leftStr) >= minFrag && measurer.measure(rightStr) >= minFrag) {
      splits.push(i);
    }
  }
  return splits;
}

function findMajorClauseSplits(tokens: SubtitleToken[], measurer: SubtitleMeasurer): number[] {
  const splits: number[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const prevText = tokens[i - 1].text.trim().replace(/[\s"”»“‘’')\]」』）]+$/u, "");
    const isArmenianMidStop = measurer.spec.code === "hy" && /[.․՝]$/u.test(prevText);
    if (!/[;:：；]$/u.test(prevText) && !isArmenianMidStop) continue;
    // Ignore Bible chapter:verse like 11:30 or Vol. 1:
    if (/\d[:：]$/u.test(prevText)) continue;
    const leftStr = renderTokenSlice(tokens, 0, i, null, measurer.spec);
    const rightStr = renderTokenSlice(tokens, i, tokens.length, null, measurer.spec);
    if (measurer.measure(leftStr) >= 16 && measurer.measure(rightStr) >= 16) {
      splits.push(i);
    }
  }
  return splits;
}

/**
 * Detects embedded short proper-title spans inside quotes (e.g., Benvenuti a "Il Regno di Dio appare sulla terra".)
 * that start after `start` and fit within `singleLimit`, so we don't split inside a show/book title.
 */
function findProtectedEmbeddedQuoteSpans(
  tokens: SubtitleToken[],
  start: number,
  end: number,
  measurer: SubtitleMeasurer,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let openIdx = -1;

  for (let i = start; i < end; i += 1) {
    const t = tokens[i].text.trim();
    const opensQuote = /^["«„“「『(（]/u.test(t);
    const closesQuote = i > start && /["»”」』)）][.,;?!…]*$/u.test(t) && (!opensQuote || t.length > 2);

    if (openIdx < 0 && opensQuote && i > start) {
      openIdx = i;
      if (closesQuote) {
        openIdx = -1;
      }
      continue;
    }
    if (openIdx >= 0 && closesQuote) {
      const sliceTotal = measurer.measure(renderTokenSlice(tokens, start, end, null, measurer.spec));
      const quotedSlice = renderTokenSlice(tokens, openIdx, i + 1, null, measurer.spec);
      const prefixSlice = renderTokenSlice(tokens, start, openIdx, null, measurer.spec);
      const suffixSlice = renderTokenSlice(tokens, i + 1, end, null, measurer.spec);
      const canBreakOutsideQuote =
        sliceTotal <= measurer.softNoBreakLimit ||
        measurer.measure(prefixSlice) >= 12 ||
        measurer.measure(suffixSlice) >= 14;
      const hasSentenceInside = /(?<!Vol|Vols|Ep|Sr|Sra|Dr|Dra|EE)[.?!]\s+[¡¿"A-ZÁÉÍÓÚÑ]/u.test(
        quotedSlice.slice(0, -1),
      );
      if (!hasSentenceInside && measurer.measure(quotedSlice) <= measurer.singleLimit && canBreakOutsideQuote) {
        spans.push([openIdx, i]);
      }
      openIdx = -1;
    }
  }
  return spans;
}

const ES_ADVERBS_AND_CONJ = new Set([
  "apenas", "incluso", "casi", "solo", "sólo", "también", "tampoco", "ya", "aún", "todavía", "siempre",
  "nunca", "jamás", "quizás", "quizá", "así", "bien", "mal", "muy", "más", "menos", "tanto", "tan",
  "cuando", "mientras", "donde", "dónde", "como", "cómo", "porque", "aunque", "si", "según", "siquiera",
  "ahí", "allí", "aquí", "acá", "entonces", "luego", "después", "antes", "hoy", "ayer", "mañana",
]);

const ES_ADJ_EXACT = new Set([
  "duro", "dura", "duros", "duras", "fuerte", "fuertes", "violento", "violenta", "violentos", "violentas",
  "nuevo", "nueva", "nuevos", "nuevas", "grande", "grandes", "malo", "mala", "malos", "malas", "mal",
  "bueno", "buena", "buenos", "buenas", "frío", "fría", "fríos", "frías", "helado", "helada", "helados", "heladas",
  "gélido", "gélida", "pequeño", "pequeña", "pequeños", "pequeñas", "siguiente", "siguientes",
  "anciano", "anciana", "ancianos", "ancianas", "delantero", "delantera", "delanteros", "delanteras",
  "izquierdo", "izquierda", "derecho", "derecha", "inferior", "superior", "grave", "graves",
  "penal", "penales", "mental", "mentales", "cerebral", "cerebrales", "severo", "severa", "municipal", "provincial",
  "nacional", "nacionales", "internacional", "local", "locales", "político", "política", "políticos", "políticas",
  "legal", "legales", "judicial", "judiciales", "móvil", "móviles", "cerrado", "cerrada", "cerrados", "cerradas", "propio", "propia", "propios", "propias",
  "público", "pública", "públicos", "públicas", "físico", "física", "religioso", "religiosa", "tiránico", "tiránica",
  "malvado", "malvada", "malvados", "malvadas", "nublado", "nublada", "continuo", "continua", "continuos", "continuas",
  "prolongado", "prolongada", "prolongados", "prolongadas", "persistente", "persistentes", "inmóvil", "inmóviles",
  "incesante", "incesantes", "constante", "constantes", "importante", "importantes",
  "vivencial", "vivenciales", "espiritual", "espirituales", "personal", "personales", "actual", "actuales",
  "real", "reales", "común", "comunes", "innato", "innata", "innatos", "innatas",
  "corrupto", "corrupta", "corruptos", "corruptas", "grandilocuente", "grandilocuentes",
  "general", "generales", "remoto", "remota", "crítico", "crítica", "típico", "típicos", "desgarrador", "desgarradoras",
]);

function isLikelySpanishAdjective(w: string): boolean {
  if (!w || w.length < 3) return false;
  if (ES_ADJ_EXACT.has(w)) return true;
  if (
    /^(?:musical|espiritual|emocional|profesional|tradicional|cultural|social|natural|moral|laboral|familiar|similar|original|esencial|especial|normal|global|mental|corporal|físico|claro|oscuro|grande|pequeño|fuerte|grave|bueno|malo|largo|corto|alto|alta|altos|altas|bajo|baja|bajos|bajas|profundo|eterno|divino|humano|celestial|terrenal|verdadero|falso|sincero|honesto|egoísta|arrogante|humilde|valioso|precioso|hermoso|terrible|horrible|brutal|cruel)e?s?$/u.test(
      w,
    )
  ) {
    return true;
  }
  return /(?:ico|ica|icos|icas|oso|osa|osos|osas|ivo|iva|ivos|ivas|ble|bles)$/u.test(w);
}

const ES_DETERMINERS = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas", "al", "del",
  "mi", "tu", "su", "mis", "tus", "sus", "nuestro", "nuestra", "nuestros", "nuestras",
  "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas", "aquel", "aquella", "aquellos", "aquellas",
]);

const ES_FINITE_VERBS_EXACT = new Set([
  "es", "son", "era", "eran", "fue", "fueron", "será", "serán", "sería", "sea", "sean",
  "está", "están", "estaba", "estaban", "estuvo", "estuvieron", "estará", "estarán",
  "ha", "han", "he", "has", "hemos", "habéis", "había", "habían", "hubo", "habrá", "habría", "haya", "hayan", "hubiera", "hubieran", "hay",
  "tiene", "tienen", "tienes", "tenía", "tenían", "tuvo", "tuvieron", "tendrá", "tendrán",
  "puede", "pueden", "puedes", "puedo", "podía", "podían", "pudo", "pudieron", "podrá", "podrán", "podría", "pueda", "puedan",
  "debe", "deben", "debes", "debía", "debían", "debería", "deberían",
  "quiere", "quieren", "quieres", "quiero", "quería", "querían", "quiso", "quisieron",
  "sabe", "saben", "sabes", "sé", "sabía", "sabían", "supo", "supieron",
  "hace", "hacen", "haces", "hago", "hacía", "hacían", "hizo", "hicieron", "hará", "harán",
  "dice", "dicen", "dices", "digo", "decía", "decían", "dijo", "dijeron",
  "da", "dan", "das", "doy", "daba", "daban", "dio", "dieron", "dará", "darán",
  "ve", "ven", "ves", "veo", "veía", "veían", "vio", "vieron",
  "va", "van", "vas", "voy", "iba", "iban",
  "viene", "vienen", "vino", "vinieron", "vendrá", "sigue", "siguen", "siguió", "siguieron",
  "suele", "suelen", "solía", "solían", "parece", "parecen", "parecía",
  "significa", "significan", "refleja", "reflejan", "alberga", "nutre", "coexisten", "interactúan",
  "logra", "logran", "logren", "permite", "permiten", "muestra", "muestran", "busca", "buscan",
  "vive", "viven", "vivió", "vivieron", "existe", "existen", "carece", "carecen", "merece", "merecen",
  "necesita", "necesitan", "incluye", "incluyen", "cuenta", "cuentan", "trata", "tratan", "intenta", "intentan",
  "continúa", "continúan", "empieza", "empiezan", "empezó", "empezaron", "comienza", "comenzó",
  "queda", "quedan", "quedó", "quedaron", "quedaba", "quedaban", "implica", "implican",
  "sufre", "sufren", "sufría", "sufrió", "recibe", "recibió", "recibieron", "duren", "reposen", "acompañen",
]);

const ES_COMPLEMENT_QUE_VERBS =
  /^(?:decir|dijo|dijeron|decía|decían|dice|dicen|ver|vi|vio|vieron|veía|veían|saber|sé|sabía|sabían|pensar|pensé|pensaba|pensaban|creer|creo|creía|creían|esperar|espero|espera|esperaba|esperaban|querer|quiero|quiere|quieren|quería|querían|quiso|pedir|pedía|pidió|pidieron|admitir|admitió|dejar|dejó|permitir|permitió|arreglar|arregló|demostrar|demostraría|mostrar|mostró|notar|noté|sentir|sentí|sentía|sintieron|parecer|parece|parecía|suponer|supone|significa|significaba|implica|impedir|evitar|temer|preocupaba|entender|entendí|comprender|comprendí|descubrir|descubrí|recordar|recordé|reconocer|aceptar|negar|asegurar|afirmar|afirmaba|ordenar|ordenaba|exigir|exige|sugerir|sugirieron)$/u;

function isLikelySpanishFiniteVerb(w: string, prevLower: string): boolean {
  if (!w || w.length < 2) return false;
  if (ES_DETERMINERS.has(prevLower)) return false;
  if (ES_FINITE_VERBS_EXACT.has(w)) return true;
  if (w.length < 4 || ES_ADJ_EXACT.has(w)) return false;
  if (
    /(?:aba|aban|ía|ían|aron|ieron|uyeron|ará|arán|erá|erán|irá|irán|aría|arían|ería|erían|iría|irían|ábamos|íamos|asteis|isteis)$/u.test(
      w,
    )
  ) {
    return true;
  }
  if (w.length >= 5 && /(?:ió|ó)$/u.test(w) && !/(?:ción|sión|xión|gión)$/u.test(w)) {
    return true;
  }
  if (
    w.length >= 5 &&
    /(?:é|í)$/u.test(w) &&
    !/^(?:comité|bebé|café|porqué|aquí|allí|así|iraní|israelí|marroquí|frenesí|carmesí|maniquí|bisturí|jabalí|colibrí)$/u.test(w)
  ) {
    return true;
  }
  if (
    w.length >= 6 &&
    /(?:amos|emos|imos)$/u.test(w) &&
    !/^(?:manos|ramos|tramos|gramos|extremos|supremos|últimos|próximos|mínimos|máximos|íntimos|legítimos|ánimos|racimos|primos)$/u.test(w)
  ) {
    return true;
  }
  return false;
}

function linguisticBreakBonus(tokens: SubtitleToken[], splitIdx: number, spec: LineBreakLanguageSpec): number {
  const profile = getLanguageGrammarProfile(spec.code);
  const leftWordRaw = tokens[splitIdx - 1].text.trim();
  const rightWordRaw = tokens[splitIdx].text.trim();
  const leftStripped = leftWordRaw.replace(/["”»’')\]」』）]+$/u, "");
  const leftParts = leftWordRaw.split(/['’]/u);
  const leftTailToken = leftParts[leftParts.length - 1] ?? leftWordRaw;
  const leftLower = leftWordRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
  const leftTailLower = leftTailToken.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
  const rightLower = rightWordRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
  const nextLower =
    splitIdx + 1 < tokens.length
      ? tokens[splitIdx + 1].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
      : "";
  const prevLower =
    splitIdx - 2 >= 0
      ? tokens[splitIdx - 2].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
      : "";

  let score = 0;
  const hasPunctEnd = /[,;:.?!\u2014\u2013、，；：।။។؟։]$/u.test(leftStripped);
  const isParentheticalConjComma =
    leftStripped.endsWith(",") &&
    (profile.bareConjBeforeComma.has(leftLower) ||
      (spec.code === "es" && /^(?:es|son|era|eran|fue|fueron)$/u.test(leftLower)));

  const isOrdinalDateContinuation = isOrdinalNumberDot(leftWordRaw, rightWordRaw, spec);
  if (isParentheticalConjComma) {
    // Never strand "y," / "pero," / "and," / "ma," at the end of a line or screen
    score -= 115;
  } else if (isOrdinalDateContinuation) {
    // Never break right between an ordinal date/year dot and its unit/month ("2025. @ godine", "10. @ decembra", "10. @ Oktober")
    score -= 145;
  } else if (!ABBREV_RE.test(`${leftWordRaw} `) && spec.sentenceEndChars.some((c) => c && leftStripped.endsWith(c))) {
    score += 58;
  } else if (/[,;:\u2014\u2013、，；：।။។؟]$/u.test(leftStripped)) {
    // Guard against parenthetical comma interrupting an incomplete modal + infinitive ("con la esperanza de poder, de alguna manera, abrirme...")
    let isIncompleteHeadBeforeParenthetical = false;
    if (
      spec.code === "es" &&
      leftStripped.endsWith(",") &&
      /^(?:poder|puedo|puede|pueden|podía|podían|pude|pudo|podría|podrían|deber|debo|debe|deben|debía|querer|quiero|quiere|quieren|quería)$/u.test(
        leftLower,
      )
    ) {
      for (let p = splitIdx; p < Math.min(tokens.length - 1, splitIdx + 4); p += 1) {
        const pt = tokens[p].text.trim();
        const pl = pt.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
        if (isLikelySpanishFiniteVerb(pl, p > 0 ? tokens[p - 1].text.trim().toLowerCase() : "")) break;
        if (pt.endsWith(",") && p + 1 < tokens.length) {
          const afterParen = tokens[p + 1].text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
          if (/(?:ar|er|ir|arse|erse|irse|arme|erme|irme|arlo|erlo|irlo|arla|erla|irla)$/u.test(afterParen)) {
            isIncompleteHeadBeforeParenthetical = true;
          }
          break;
        }
      }
    }
    // In Spanish 3-item coordinate NP lists ("la fama, el provecho y el estatus"), keep the list cohesive unless it's a true clause comma
    let isNpListComma = false;
    if (spec.code === "es" && leftStripped.endsWith(",") && !isLikelySpanishFiniteVerb(leftLower, prevLower)) {
      const look1 = nextLower;
      const look2 =
        splitIdx + 2 < tokens.length
          ? tokens[splitIdx + 2].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
          : "";
      const look3 =
        splitIdx + 3 < tokens.length
          ? tokens[splitIdx + 3].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
          : "";
      if (
        (look1 === "y" || look1 === "e" || look1 === "o" || look2 === "y" || look2 === "e" || look2 === "o" || look3 === "y" || look3 === "e" || look3 === "o") &&
        !isLikelySpanishFiniteVerb(rightLower, leftLower) &&
        !profile.clauseStarters.has(rightLower)
      ) {
        isNpListComma = true;
      }
    }
    if (isIncompleteHeadBeforeParenthetical) {
      score -= 82;
    } else {
      score += spec.code === "es" ? (isNpListComma ? 12 : 54) : 46;
    }
  } else if (/["»”」』）)]$/u.test(leftWordRaw)) {
    score += 18;
  }

  const isClauseStarter = profile.clauseStarters.has(rightLower);
  if (rightWordRaw.endsWith(",") && profile.bareConjBeforeComma.has(rightLower)) {
    score += 48;
  } else if (isClauseStarter) {
    score += spec.code === "es" && /^(?:hasta|desde|sobre|entre|mediante|hacia|contra|tras|durante)$/u.test(rightLower) ? 18 : 28;
  }
  if (/^["«„“「『（(¿¡]/u.test(rightWordRaw)) {
    score += hasPunctEnd && /^[¿¡"“«]/u.test(rightWordRaw) ? 26 : 18;
  }

  if (spec.code === "es" && !hasPunctEnd) {
    // Protect "hermanos y hermanas", "comer y beber", "diestra y siniestra", and Latin "in situ"
    if (
      (leftLower === "hermanos" && rightLower === "y" && nextLower.startsWith("hermana")) ||
      ((leftLower === "comer" || leftLower === "comen" || leftLower === "comemos") && rightLower === "y" && nextLower.startsWith("beb")) ||
      (leftLower === "diestra" && rightLower === "y" && nextLower === "siniestra")
    ) {
      score -= 65;
    }
    if (leftLower === "in" && rightLower.startsWith("situ")) {
      score -= 95;
    }

    // 1. Distinguish phrase-internal "y/e/o/u" (adj+y+adj, noun+y+noun) from clause/VP coordination
    if (rightLower === "ni") {
      score += 6;
    } else if (rightLower === "y" || rightLower === "e" || rightLower === "o" || rightLower === "u") {
      let hasVerbOnLeft = false;
      for (let t = Math.max(0, splitIdx - 7); t < splitIdx; t += 1) {
        const tw = tokens[t].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
        const tp = t > 0 ? tokens[t - 1].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() : "";
        if (isLikelySpanishFiniteVerb(tw, tp) || /(?:ar|er|ir)(?:me|te|se|nos|lo|la|los|las|le|les)?$/u.test(tw)) {
          hasVerbOnLeft = true;
          break;
        }
      }
      const nextIsInfOrGerund =
        nextLower.length >= 4 &&
        !/^(?:lugar|hogar|pesar|altar|mar|par|mujer|poder|deber|placer|taller|ayer|líder|carácter|primer|tercer|cualquier)$/u.test(
          nextLower,
        ) &&
        /(?:ando|iendo|ar|er|ir|arme|arte|arse|arnos|arlo|arla|arlos|arlas|arle|arles|erme|erte|erse|ernos|erlo|erla|erlos|erle|irme|irte|irse|irnos|irlo|irla|irle)$/u.test(
          nextLower,
        );
      const nextStartsParallelClause =
        hasVerbOnLeft &&
        /^(?:el|la|los|las|un|una|unos|unas|mi|tu|su|mis|tus|sus|este|esta|ese|esa|todo|toda|todos|todas|nada|nadie|alguien|algunos|algunas)$/u.test(
          nextLower,
        ) &&
        splitIdx + 2 < tokens.length &&
        hasSpanishVerbalNucleus(
          tokens,
          splitIdx + 2,
          Math.min(tokens.length, splitIdx + 7),
          isLikelySpanishFiniteVerb,
        );
      const startsClauseOrVp =
        /^(?:me|te|se|nos|os|le|les|lo|no|nunca|jamás|también|tampoco|luego|después|ya|aún|todavía|solo|siempre|así|que|cuando|si|como|donde|dónde|quien|quién|cuál|cuáles|a|al|en|por|para|con|sin|sobre|tras|hasta|desde|de)$/u.test(
          nextLower,
        ) ||
        nextIsInfOrGerund ||
        isLikelySpanishFiniteVerb(nextLower, rightLower) ||
        nextStartsParallelClause;
      if (startsClauseOrVp) {
        score += 5; // +33 total, beating internal locative prepositions (+20)
      } else if (
        ES_DETERMINERS.has(nextLower) &&
        (ES_DETERMINERS.has(prevLower) || isLikelySpanishAdjective(prevLower)) &&
        !/(?:ado|ada|ados|adas|ido|ida|idos|idas)$/u.test(leftLower)
      ) {
        // Coordinate determined NPs ("la alta estima @ y los elogios", "mi orgullo @ y mi estatus") stay together
        score -= 38;
      } else {
        // Neutralize +28 down to +4 so real clause/predicate breaks win without hurting coordinate participles ("golpeada @ y torturada")
        score -= 24;
      }
    }

    // 2. Dampen tight manner prepositional modifiers ("con fuerza", "con frialdad", "sin control")
    if (
      rightLower === "con" &&
      !/^(?:el|la|los|las|un|una|unos|unas|ese|esa|esos|esas|este|esta|estos|estas|mi|tu|su|mis|tus|sus|todo|toda|todos|todas)$/u.test(
        nextLower,
      )
    ) {
      score -= 32;
    }
    if (
      rightLower === "sin" &&
      !/^(?:que|siquiera|embargo|el|la|los|las|un|una|ningún|ninguna)$/u.test(nextLower)
    ) {
      score -= 32;
    }

    // 3. Dampen complement/correlative "que", degree "lo + Adj/Adv + que", and conjunctive idioms ("cada/una vez que", "siempre que", "a medida que")
    const prev2Lower =
      splitIdx - 3 >= 0
        ? tokens[splitIdx - 3].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
        : "";
    const isLoDegreeBeforeQue =
      rightLower === "que" &&
      ((prevLower === "lo" && leftLower.length >= 3) ||
        (prev2Lower === "lo" && /^(?:más|menos|tan|muy)$/u.test(prevLower) && leftLower.length >= 3));
    const isConjunctiveIdiomBeforeQue =
      rightLower === "que" &&
      (((prevLower === "cada" || prevLower === "una" || prevLower === "otra" || prevLower === "toda") && leftLower === "vez") ||
        (prevLower === "a" && leftLower === "medida") ||
        (prevLower === "al" && leftLower === "igual") ||
        /^(?:siempre|ahora|mientras|aun|aunque)$/u.test(leftLower));
    if (
      (rightLower === "que" && /^(?:el|la|los|las|lo)$/u.test(leftLower)) ||
      isLoDegreeBeforeQue ||
      isConjunctiveIdiomBeforeQue
    ) {
      score -= 68;
    } else if (
      rightLower === "que" &&
      (ES_COMPLEMENT_QUE_VERBS.test(leftLower) || leftLower === "tanto")
    ) {
      score -= 32;
    } else if (leftLower === "que" && !hasPunctEnd) {
      // Never reward stranding bare "que" at line end (e.g. "para que@", "de que@", "espera que@")
      score -= 45;
    }
    // Boost breaking BEFORE "lo + [Adj/Adv] + que" and BEFORE "cada/una vez que", "siempre que", "a medida que", "al igual que"
    const next2Lower =
      splitIdx + 2 < tokens.length
        ? tokens[splitIdx + 2].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
        : "";
    const next3Lower =
      splitIdx + 3 < tokens.length
        ? tokens[splitIdx + 3].text.trim().replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "").toLowerCase()
        : "";
    if (
      (rightLower === "lo" &&
        ((nextLower.length >= 3 && next2Lower === "que") ||
          (/^(?:más|menos|tan|muy)$/u.test(nextLower) && next2Lower.length >= 3 && next3Lower === "que"))) ||
      ((rightLower === "cada" || rightLower === "una") && nextLower === "vez" && next2Lower === "que") ||
      (rightLower === "siempre" && nextLower === "que") ||
      (rightLower === "a" && nextLower === "medida" && next2Lower === "que") ||
      (rightLower === "al" && nextLower === "igual" && next2Lower === "que")
    ) {
      score += 26;
    }

    // 4. Boost locative/causal/directional/infinitival adjuncts ("en el...", "frente a...", "a un centro...", "obligarlo @ a dar...")
    if (
      rightLower === "en" &&
      /^(?:el|la|los|las|un|una|unos|unas|ese|esa|esos|esas|este|esta|estos|estas|aquel|aquella|mi|tu|su|mis|tus|sus|centros?|prisión|medio)$/u.test(
        nextLower,
      ) &&
      leftLower !== "puerta"
    ) {
      score += 20;
    }
    if (rightLower === "frente" && nextLower === "a") {
      score += 18;
    }
    if (rightLower === "junto" && (nextLower === "con" || nextLower === "a" || nextLower === "al")) {
      score += 20;
    }
    if (rightLower === "solo" && /^(?:por|para|cuando|si|porque|así)$/u.test(nextLower)) {
      score += 24;
    }
    if ((rightLower === "para" || rightLower === "sin" || rightLower === "hasta") && nextLower === "que") {
      score += 14;
    }
    if (
      /^(?:cuál|cuáles|quién|quiénes|dónde|cómo|cuándo|cuánto|cuánta|cuántos|cuántas)$/u.test(rightLower) ||
      ((rightLower === "por" || rightLower === "para") && nextLower === "qué")
    ) {
      score += 24;
    }
    if (
      rightLower === "a" &&
      nextLower === "la" &&
      splitIdx + 2 < tokens.length &&
      tokens[splitIdx + 2].text.trim().toLowerCase() === "luz"
    ) {
      score += 18;
    }
    if (
      rightLower === "bajo" &&
      /^(?:el|la|los|las|un|una|su|sus)$/u.test(nextLower)
    ) {
      score += 18;
    }
    if (
      rightLower === "como" &&
      /^(?:este|esta|estos|estas|ese|esa|esos|esas)$/u.test(nextLower)
    ) {
      score -= 28;
    }
    if (
      rightLower === "de" &&
      nextLower === "la" &&
      splitIdx + 2 < tokens.length &&
      tokens[splitIdx + 2].text.trim() === "Iglesia"
    ) {
      score += 18;
    }
    if (
      rightLower === "por" &&
      (/^(?:el|la|los|las|un|una|su|sus|todo|toda|todos|todas|estos|estas|esos|esas|miedo)$/u.test(nextLower) ||
        /(?:ar|er|ir|arse|erse|irse)$/u.test(nextLower))
    ) {
      score += /(?:ar|er|ir|arse|erse|irse)$/u.test(nextLower) ? 24 : 18;
    }
    if (
      rightLower === "a" &&
      /(?:ar|er|ir|arse|erse|irse|arme|erme|irme|arlo|erlo|irlo|arla|erla|irla|arlos|erlos|irlos)$/u.test(nextLower) &&
      !/^(?:dar|ir|fue|fueron|va|van|iba|iban|volver|volvió|volvieron|empezar|empezó|empezaron|comenzar|comenzó|llegar|llegó|llegaba|salir|salió)$/u.test(
        leftLower,
      )
    ) {
      score += 18;
    } else if (
      (rightLower === "al" && nextLower !== "vapor") ||
      (rightLower === "a" && /^(?:un|una|unos|unas|la|las|los)$/u.test(nextLower))
    ) {
      if (
        /^(?:llevó|llevaron|llevada|llevado|enviaron|enviada|trasladaron|regresar|volver|vuelta|fuerza|señaló|arrojaron|ataron|encadenaron|sujetaron|subían|subieron|mandaron)$/u.test(
          leftLower,
        )
      ) {
        score += 18;
      }
    }

    // 4c. Sacred/theological phrase cohesion ("palabras de Dios", "Iglesia de Dios Todopoderoso", "Dios Todopoderoso", "evangelio del Señor", "someterme a Él")
    if (
      (leftWordRaw === "Iglesia" && rightLower === "de" && nextLower === "dios") ||
      (leftWordRaw === "Dios" && rightWordRaw.startsWith("Todopoderoso"))
    ) {
      score -= 115;
    } else if (
      /^(?:de|del|a|en|con|para|por)$/u.test(rightLower) &&
      /^(?:dios|señor|él|cristo|jesús|satanás|creador)$/u.test(nextLower) &&
      !profile.nonFinalWords.has(leftLower)
    ) {
      score -= 42;
    }

    // 4d. Protect [Determiner + Pre-Adj/Noun + Noun/Post-Adj] ("las principales rutas", "las diversas condiciones", "el notable carácter")
    if (
      /^(?:el|la|los|las|un|una|unos|unas|mi|tu|su|mis|tus|sus|este|esta|estos|estas|ese|esa|esos|esas)$/u.test(
        prevLower,
      ) &&
      !profile.nonFinalWords.has(leftLower) &&
      !profile.clauseStarters.has(rightLower) &&
      !ES_ADVERBS_AND_CONJ.has(rightLower) &&
      !isLikelySpanishFiniteVerb(rightLower, leftLower) &&
      !/^(?:de|del|en|a|al|por|para|con|sin|es|son|era|eran|fue|fueron|ha|han|había|habían|se|me|te|le|les|nos|no|que)$/u.test(
        rightLower,
      ) &&
      !/(?:ando|iendo|aron|ieron)$/u.test(rightLower)
    ) {
      score -= 36;
    }
    // and lexical compound nouns ("centro de detención", "suelo de cemento", "jefe de la celda")
    const leftCapMid = /^\p{Lu}/u.test(leftWordRaw) && splitIdx - 1 > 0;
    const rightCap = /^\p{Lu}/u.test(rightWordRaw) && !/^(?:Él|Su|Sus|Tu|Tus|Tuyo|Tuya|Tuyos|Tuyas)$/u.test(rightWordRaw);
    if (leftCapMid && rightCap) {
      // Never split adjacent capitalized words ("Departamento@Provincial", "Seguridad@Pública", "Dios@Todopoderoso")
      score -= 85;
    } else if (rightLower === "de" && leftLower.length >= 3 && !profile.nonFinalWords.has(leftLower)) {
      const bareNounCompound =
        !/^(?:el|la|los|las|un|una|unos|unas|este|esta|ese|esa|mi|tu|su|mis|tus|sus|que|quien|donde|dónde|cómo|cuándo)$/u.test(
          nextLower,
        ) &&
        !/^(?:antes|después|luego|cerca|lejos|encima|debajo|dentro|fuera|alrededor|además|acerca|través|pesar)$/u.test(
          leftLower,
        ) &&
        !/(?:ar|er|ir)$/u.test(nextLower);
      if (leftLower === "jefe" && nextLower === "la") {
        score -= 36;
      } else if (
        bareNounCompound &&
        /^(?:centro|centros|lugar|lugares|suelo|tabla|botella|cubo|cubos|hombre|mujer|policía|policías|academia|reeducación|enfermedad|dolor|dolores|trozo|pizca|capa|corriente|examen|tratamiento|información|libertad|lavado|toma|punto|puntos|falta|orden|estilo|calidad|nivel|silla|comité|línea|base|análisis|gestión)$/u.test(
          leftLower,
        )
      ) {
        score -= 38;
      }
    }

    // 5. Boost Subject -> Predicate boundary (except inside short relative clauses like "lo que Dios dice")
    const leftIsShortRelSubj = /^(?:que|quien|quienes|donde|dónde|cuando|como)$/u.test(prevLower);
    const leftIsAdverbOrConj =
      ES_ADVERBS_AND_CONJ.has(leftLower) || (leftLower.endsWith("mente") && leftLower.length >= 7);
    if (leftIsShortRelSubj && isLikelySpanishFiniteVerb(rightLower, leftLower)) {
      score -= 45;
    } else if (
      !profile.nonFinalWords.has(leftLower) &&
      !leftIsAdverbOrConj &&
      leftLower.length > 2 &&
      !isLikelySpanishFiniteVerb(leftLower, prevLower)
    ) {
      const startsPredicate =
        /^(?:me|te|se|nos|le|les)$/u.test(rightLower) ||
        (/^(?:no|nunca|jamás|también|solo)$/u.test(rightLower) && nextLower !== "solo") ||
        isLikelySpanishFiniteVerb(rightLower, leftLower);
      if (startsPredicate) {
        score += 22;
      }
    } else if (
      (leftIsAdverbOrConj && /^(?:apenas|incluso|casi|realmente|simplemente|totalmente|verdaderamente|real)$/u.test(leftLower)) &&
      (isLikelySpanishFiniteVerb(rightLower, leftLower) || /^(?:me|te|se|nos|le|les|lo|la|no)$/u.test(rightLower))
    ) {
      score -= 45;
    }

    // 6. Protect fixed Spanish idioms & Noun+Adjective / Pre-nominal Adj+Noun pairs
    if (
      (leftLower === "pies" && rightLower === "a") ||
      (prevLower === "pies" && leftLower === "a" && rightLower === "cabeza") ||
      (leftLower === "patas" && rightLower === "para") ||
      (prevLower === "patas" && leftLower === "para" && rightLower === "arriba") ||
      (leftLower === "puerta" && rightLower === "en") ||
      (rightLower === "al" && nextLower === "vapor") ||
      (rightLower === "por" && (nextLower === "completo" || nextLower === "encima")) ||
      (rightLower === "por" && nextLower === "la" && splitIdx + 2 < tokens.length && tokens[splitIdx + 2].text.trim().toLowerCase().startsWith("fuerza")) ||
      (rightLower === "a" && (nextLower === "propósito" || nextLower === "menudo")) ||
      (rightLower === "en" && nextLower === "alta")
    ) {
      score -= 55;
    }
    const rightIsNounCandidate =
      rightLower.length >= 3 &&
      !profile.clauseStarters.has(rightLower) &&
      !profile.nonFinalWords.has(rightLower) &&
      !ES_ADVERBS_AND_CONJ.has(rightLower) &&
      !isLikelySpanishFiniteVerb(rightLower, leftLower);
    if (
      /^(?:gélido|gélida|pequeño|pequeña|pequeños|pequeñas|siguiente|siguientes|anciano|anciana|mal|buen|gran|grandes|mayor|mayores|menor|menores|mejor|mejores|peor|peores|enorme|enormes|desgarradoras?|primer|primero|primera|primeros|primeras|segundo|segunda|tercer|tercero|tercera|cuarto|cuarta|quinto|quinta|último|última|mediana)$/u.test(
        leftLower,
      ) ||
      (ES_ADJ_EXACT.has(leftLower) &&
        rightIsNounCandidate &&
        (ES_DETERMINERS.has(prevLower) ||
          isLikelySpanishFiniteVerb(prevLower, "") ||
          /(?:ado|ada|ido|ida|ído|ída|ar|er|ir|ando|iendo)$/u.test(prevLower) ||
          /^(?:de|en|con|por|para|sin|a|y|o|ni)$/u.test(prevLower)))
    ) {
      score -= 50;
    } else if ((rightLower === "juntos" || rightLower === "juntas") && !profile.nonFinalWords.has(leftLower)) {
      score -= 60;
    } else if (
      /^(?:bien|pronto|muchísimo|muchísima)$/u.test(rightLower) &&
      (isLikelySpanishFiniteVerb(leftLower, prevLower) || /(?:ar|er|ir|arse|erse|irse|arme|erme|irme|arlo|erlo|irlo)$/u.test(leftLower))
    ) {
      score -= 38;
    } else if (
      rightLower.endsWith("mente") &&
      rightLower.length >= 7 &&
      !profile.nonFinalWords.has(leftLower) &&
      !profile.clauseStarters.has(leftLower)
    ) {
      score -= 28;
    } else if (!profile.nonFinalWords.has(leftLower) && !profile.clauseStarters.has(leftLower) && isLikelySpanishAdjective(rightLower)) {
      score -= 32;
    }
  }

  // Isolated per-language proclitic / postposition / sacred-name checks (ZERO cross-language word contamination)
  if (!hasPunctEnd) {
    // Keep "de/a/en" attached before quoted book titles ("en el volumen 1 de@"La Palabra..."")
    const isSpanishPrepBeforeBookQuote =
      spec.code === "es" &&
      /^(?:de|a|en)$/u.test(leftLower) &&
      /^["«“']/u.test(rightWordRaw);
    const isIndonesianPrepBeforeProperTitle =
      spec.code === "id" &&
      (leftLower === "di" || leftLower === "dari") &&
      /^(?:Kerajaan|Gereja|Firman|Ikuti)$/u.test(rightWordRaw);
    const isSpanishPronominalDem =
      spec.code === "es" &&
      /^(?:este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas)$/u.test(leftLower) &&
      (prevLower === "como" || /^(?:es|son|era|eran|fue|fueron|tiene|tienen|puede|pueden|la|lo|se|no)$/u.test(rightLower));
    const isDutchVerbZijn =
      spec.code === "nl" &&
      leftLower === "zijn" &&
      (prevLower === "gerust" || profile.clauseStarters.has(rightLower) || rightLower === "zolang");
    if (
      !isSpanishPrepBeforeBookQuote &&
      !isIndonesianPrepBeforeProperTitle &&
      !isSpanishPronominalDem &&
      !isDutchVerbZijn &&
      (profile.nonFinalWords.has(leftLower) || (leftParts.length === 1 && profile.nonFinalWords.has(leftTailLower)))
    ) {
      score -= 95;
    }
    const rightStrippedCase = rightWordRaw.replace(/^[^\p{L}\p{N}]+/gu, "");
    if (profile.nonInitialWords.has(rightLower) && !/^\p{Lu}/u.test(rightStrippedCase)) {
      score -= 90;
    }
    if (profile.elidedProcliticRe && profile.elidedProcliticRe.test(leftWordRaw)) {
      score -= 110;
    }

    // Per-language sacred church name & tight morphological bindings for non-Spanish languages
    if (spec.code === "it" && ((leftWordRaw === "Chiesa" && rightLower === "di" && nextLower === "dio") || (leftWordRaw === "Dio" && rightWordRaw.startsWith("Onnipotente")))) {
      score -= 115;
    } else if (spec.code === "fr" && ((leftWordRaw === "Église" && rightLower === "de" && nextLower === "dieu") || (leftWordRaw === "Dieu" && rightWordRaw.startsWith("Tout-Puissant")))) {
      score -= 115;
    } else if (spec.code === "pt" && ((leftWordRaw === "Igreja" && rightLower === "de" && nextLower === "deus") || (leftWordRaw === "Deus" && rightWordRaw.startsWith("Todo-Poderoso")) || (leftWordRaw === "PC" && rightWordRaw.startsWith("Chinês")))) {
      score -= 115;
    } else if (spec.code === "en" && ((leftWordRaw === "Church" && rightLower === "of" && nextLower === "almighty") || (leftWordRaw === "Almighty" && rightWordRaw.startsWith("God")))) {
      score -= 115;
    } else if (
      spec.code === "nl" &&
      ((leftWordRaw === "Kerk" && rightLower === "van" && nextLower === "almachtige") ||
        (leftWordRaw === "Almachtige" && rightWordRaw.startsWith("God")) ||
        (leftLower === "gerust" && rightLower === "zijn") ||
        (/^(?:op|aan|uit|af|mee|toe)$/u.test(rightLower) &&
          (/[,;:.?!]$/u.test(rightWordRaw) || /^(?:om|als|dat|wanneer|zodat|terwijl|omdat|en)$/u.test(nextLower))))
    ) {
      score -= 115;
    } else if (
      spec.code === "de" &&
      ((leftWordRaw === "Kirche" && rightLower === "des" && nextLower.startsWith("allmächtigen")) ||
        (leftWordRaw.startsWith("Allmächtig") && rightWordRaw.startsWith("Gott")) ||
        (leftWordRaw.startsWith("Kommunistische") && rightWordRaw.startsWith("Partei")))
    ) {
      score -= 115;
    } else if (
      spec.code === "pl" &&
      ((/^kości(?:ół|oła|ołowi|ele)$/iu.test(leftLower) && rightWordRaw === "Boga") ||
        ((leftWordRaw === "Bóg" || leftWordRaw === "Boga") && rightWordRaw.startsWith("Wszechmogąc")))
    ) {
      score -= 115;
    } else if (
      spec.code === "hu" &&
      ((leftWordRaw === "Mindenható" && rightWordRaw.startsWith("Isten")) ||
        (prevLower === "mindenható" && leftWordRaw === "Isten" && rightWordRaw.startsWith("Egyház")) ||
        (rightLower === "meg" &&
          tokens
            .slice(Math.max(0, splitIdx - 4), splitIdx)
            .some((t) => /^(?:nem|ne|sem|se)$/iu.test(t.text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")))))
    ) {
      score -= 115;
    } else if (
      spec.code === "bg" &&
      ((leftWordRaw.startsWith("Църква") && rightLower === "на" && nextLower.startsWith("всемогъщ")) ||
        (leftWordRaw.startsWith("Всемогъщ") && rightWordRaw.startsWith("Бог")) ||
        (/(?:йки|ейки|айки)$/u.test(leftLower) && (rightLower === "се" || rightLower === "си")) ||
        (/^(?:ми|ти|му|си|ѝ)$/u.test(rightLower) &&
          (/[,;:.?!]$/u.test(rightWordRaw) ||
            splitIdx + 1 >= tokens.length ||
            /^(?:и|а|но|или|че|за|от|в|във|на|с|със|към|като|без|преди|след|през)$/u.test(nextLower) ||
            /(?:та|то|те|ът|ят)$/u.test(leftLower))))
    ) {
      score -= 115;
    } else if (
      (spec.code === "sr" || spec.code === "hr") &&
      ((leftWordRaw.startsWith("Crkv") && rightWordRaw.startsWith("Svemoguć")) ||
        (leftWordRaw.startsWith("Svemoguć") && rightWordRaw.startsWith("Bog")) ||
        (leftWordRaw === "Pokrajinskog" && rightLower === "odeljenja"))
    ) {
      score -= 115;
    } else if (
      spec.code === "id" &&
      ((leftWordRaw === "Gereja" && rightWordRaw === "Tuhan" && nextLower === "yang") ||
        (leftWordRaw === "Tuhan" && rightWordRaw === "Yang" && nextLower.startsWith("mahakuasa")) ||
        (leftWordRaw === "Yang" && rightWordRaw.startsWith("Mahakuasa")) ||
        (leftLower === "mahakuasa" && /^\p{Lu}/u.test(rightWordRaw)) ||
        (leftLower === "nyanyikan" && rightLower === "bersama") ||
        (/^(?:orang|didikan|hal|siapa|apa)$/u.test(leftLower) && rightLower === "yang"))
    ) {
      score -= 115;
    } else if (spec.code === "id") {
      // Indonesian compound locative prepositions ("di bawah pengaruh", "di hadapan Tuhan", "ke dalam...") & lexical compounds
      if (
        (/^(?:di|ke|dari)$/u.test(prevLower) &&
          /^(?:dalam|luar|atas|bawah|depan|belakang|samping|antara|tengah|hadapan|sekitar|balik|sisi|seberang)$/u.test(leftLower)) ||
        (leftLower === "sama" && (rightLower === "sekali" || rightLower === "lain" || rightLower === "seperti")) ||
        (/^(?:sesuai|sejalan|berkaitan|berhubungan|sebanding|dibandingkan|bersama)$/u.test(leftLower) && rightLower === "dengan") ||
        (leftLower === "apa" && rightLower === "yang") ||
        (leftLower === "air" && rightLower === "mata") ||
        (leftLower === "tatap" && rightLower === "muka") ||
        (leftLower === "keras" && rightLower === "kepala") ||
        (leftLower === "sekuat" && rightLower === "tenaga") ||
        (leftLower === "pendatang" && rightLower === "baru") ||
        (leftLower === "watak" && rightLower === "rusak") ||
        (leftLower === "rumah" && rightWordRaw.startsWith("Tuhan")) ||
        (leftLower === "pekerjaan" && rightWordRaw.startsWith("Tuhan")) ||
        (leftLower === "satu" && rightLower === "sama") ||
        (leftLower === "oleh" && (rightLower === "karena" || rightLower === "sebab")) ||
        (/^(?:karena|selain|setelah|sebelum|sementara|sejak)$/u.test(leftLower) && (rightLower === "itu" || rightLower === "ini")) ||
        (/^(?:meskipun|walaupun|namun|kendati)$/u.test(leftLower) && (rightLower === "demikian" || rightLower === "begitu")) ||
        ((leftLower === "tetapi" || leftLower === "melainkan" || leftLower === "namun") && rightLower === "juga") ||
        (leftLower === "hati" && rightLower === "nurani") ||
        (leftLower === "akal" && rightLower === "budi") ||
        (leftLower === "kasih" && (rightLower === "karunia" || rightLower === "sayang")) ||
        (leftLower === "akhir" && rightLower === "zaman") ||
        (leftLower === "umat" && (rightLower === "manusia" || rightLower === "kristen")) ||
        (leftLower === "tanggung" && rightLower === "jawab") ||
        (leftLower === "kerja" && rightLower === "sama") ||
        (leftLower === "sudut" && rightLower === "pandang") ||
        (leftLower === "jalan" && (rightLower === "keluar" || rightLower === "masuk")) ||
        (leftLower === "kemampuan" && rightLower === "kerja") ||
        (leftLower === "kesaksian" && rightLower === "pengalaman") ||
        ((leftLower === "mendapat" || leftLower === "mendapatkan") &&
          /^(?:manfaat|hasil|perkenan|keselamatan|berkat|pujian|penghargaan|sesuatu)$/u.test(rightLower)) ||
        (leftLower === "luar" && rightLower === "biasa") ||
        (leftLower === "manusia" && rightLower === "super") ||
        (leftLower === "tokoh" && rightLower === "besar") ||
        (leftLower === "orang" && (rightLower === "biasa" || rightLower === "lain" || rightLower === "baru")) ||
        (leftLower === "saling" && /^(?:me|ber|ter)/u.test(rightLower)) ||
        ((leftLower === "dipandang" || leftLower === "memandang") && rightLower === "tinggi") ||
        (leftLower === "merasa" && /^(?:puas|senang|bangga|takut|malu|bersalah)$/u.test(rightLower)) ||
        (leftLower === "roh" && rightLower === "kudus") ||
        (leftLower === "juru" && rightLower === "selamat") ||
        (leftLower === "anak" && rightLower === "domba") ||
        (leftLower === "firman" && rightWordRaw.startsWith("Tuhan")) ||
        (leftLower === "kerajaan" && rightWordRaw.startsWith("Tuhan")) ||
        (leftLower === "tingkat" && (rightLower === "atas" || rightLower === "bawah")) ||
        ((leftLower === "atas" || leftLower === "bawah") && prevLower !== "tingkat" && !profile.clauseStarters.has(rightLower)) ||
        (leftLower === "banyak" && !/^(?:begitu|sangat|kasih|cukup|terlalu)$/u.test(prevLower) && !profile.clauseStarters.has(rightLower)) ||
        (/^(?:\d+|satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|belasan|puluhan|ratusan|ribuan)$/u.test(leftLower) &&
          !profile.clauseStarters.has(rightLower))
      ) {
        score -= 82;
      } else if (leftLower === "bahwa" && splitIdx >= 2) {
        // Empirical Indonesian subtitle law (23:2 in corpus): cognitive/speech/copula + bahwa breaks AFTER "bahwa"!
        score += 34;
      } else if (rightLower === "bahwa") {
        score -= 22;
      } else if (leftLower === "adalah" && /^(?:karena|bahwa|untuk|ketika|jika|orang|orang-orang)$/u.test(rightLower)) {
        score += 16;
      } else if (isIndonesianPrepBeforeProperTitle) {
        score += 24;
      } else if (/^(?:ini|itu|tersebut)$/u.test(rightLower) && !profile.clauseStarters.has(leftLower)) {
        // Post-nominal Indonesian demonstratives ("hal ini", "orang itu", "firman tersebut") bind tightly to preceding noun
        score -= 35;
      } else if (leftLower === "mampu" && /^(?:me|ber|ter|di|ke|pe)/u.test(rightLower)) {
        score -= 45;
      }
    } else if ((spec.code === "hmn" || spec.code === "hmn-report") && /^(?:vajtswv|muaj|hwj|loj|kawg)$/iu.test(leftLower) && /^(?:tus|hwj|chim|kawg|nkaus)$/iu.test(rightLower)) {
      score -= 75;
    } else if (spec.code === "de" && /^\d+([.,]\d+)?$/u.test(leftStripped) && /^\p{Lu}/u.test(rightWordRaw)) {
      score -= 80;
    }

    if (
      spec.code !== "de" &&
      spec.code !== "es" &&
      splitIdx - 1 > 0 &&
      /^\p{Lu}/u.test(leftWordRaw) &&
      /^\p{Lu}/u.test(rightWordRaw) &&
      !/^(?:Él|Su|Sus|Tu|Tus|Tuyo|Tuya|Tuyos|Tuyas|Nya|Mu|Ku)$/u.test(rightWordRaw)
    ) {
      // Keep multi-word Proper Names / Place Names intact across languages ("Burkina Faso", "Saudari Virginie", "Amerika Serikat")
      score -= 78;
    }

    // Strictly Spanish-only compound conjunctions, prepositions, numbers & verbal periphrases
    if (spec.code === "es") {
      if (
        /^(?:cuando|mientras|donde|dónde|porque|aunque|si|según|apenas|cuál|cuáles|quién|quiénes|cómo|cuándo|cuánto|cuánta|cuántos|cuántas|qué)$/u.test(
          leftLower,
        )
      ) {
        score -= 85;
      }
      if (leftLower === "acuerdo" && rightLower === "con") {
        score -= 95;
      } else if (
        ((leftLower === "así" || leftLower === "sino" || leftLower === "para" || leftLower === "tenía" || leftLower === "tenían" || leftLower === "tener" || leftLower === "había" || leftLower === "hay" || leftLower === "supone") && rightLower === "que") ||
        ((leftLower === "antes" || leftLower === "después" || leftLower === "luego" || leftLower === "pesar" || leftLower === "vez" || leftLower === "fin" || leftLower === "cuenta" || leftLower === "trató" || leftLower === "trataron" || leftLower === "tratar" || leftLower === "trataba" || leftLower === "aras" || leftLower === "cargo" || leftLower === "base" || leftLower === "medio" || leftLower === "lado" || leftLower === "luz" || leftLower === "encima" || leftLower === "debajo" || leftLower === "dentro" || leftLower === "fuera" || leftLower === "delante" || leftLower === "detrás" || leftLower === "acerca" || leftLower === "alrededor" || leftLower === "respecto" || leftLower === "dejar" || leftLower === "dejó" || leftLower === "dejaron" || leftLower === "dejaba" || leftLower === "dejaban" || leftLower === "dejado" || leftLower === "deja" || leftLower === "acabar" || leftLower === "acabó" || leftLower === "acabaron" || leftLower === "acababa" || leftLower === "acabábamos" || leftLower === "enteró" || leftLower === "enteraron") && (rightLower === "de" || rightLower === "del")) ||
        (leftLower === "cuanto" && rightLower === "a") ||
        (prevLower === "poco" && leftLower === "a" && rightLower === "poco") ||
        (leftLower === "de" && rightLower === "que" && /^(?:cuenta|antes|después|luego|pesar|miedo|fin)$/u.test(prevLower)) ||
        (leftLower === "como" && /^(?:si|este|esta|estos|estas|ese|esa|esos|esas)$/u.test(rightLower)) ||
        (leftLower === "junto" && (rightLower === "con" || rightLower === "a" || rightLower === "al")) ||
        ((leftLower === "hecho" || leftLower === "hizo" || leftLower === "hicieron" || leftLower === "hacer") && rightLower === "pedazos") ||
        (leftLower === "dar" && /^(?:seguimiento|testimonio|inicio|lugar|gracias|cabida)$/u.test(rightLower)) ||
        (rightLower === "a" && nextLower === "cabo" && /^(?:llevar|lleva|llevan|llevó|llevaron|llevado|bien)$/u.test(leftLower)) ||
        (leftLower === "a" && rightLower === "cabo") ||
        (/^(?:yo|tú|él|ella|sí|nosotros|nosotras|ellos|ellas)$/u.test(leftLower) && /^(?:solo|sola|solos|solas|mismo|misma|mismos|mismas)$/u.test(rightLower)) ||
        (prevLower === "a" && /^(?:sí|mí|ti)$/u.test(leftLower) && rightLower.startsWith("mism")) ||
        ((leftLower === "medio" || leftLower === "media") && prevLower !== "en" && !profile.clauseStarters.has(rightLower) && rightLower !== "de") ||
        (/^(?:qué|cuánto|cuánta|cuántos|cuántas)$/u.test(leftLower) && !/^(?:por|de|a|en|con|para)$/u.test(prevLower)) ||
        (leftLower === "incluso" && (rightLower === "antes" || rightLower === "después" || rightLower === "cuando" || rightLower === "si")) ||
        (leftLower === "poco" && /^(?:antes|después|más|menos|a)$/u.test(rightLower)) ||
        (leftLower === "miedo" && rightLower === "a")
      ) {
        score -= 80;
      }
      if (
        /^(?:solo|sólo|también|ya|aún|todavía|nunca|jamás|siempre|siquiera)$/u.test(leftLower) &&
        (!profile.clauseStarters.has(rightLower) || /^(?:por|para|cuando|si|porque|que|sin|con)$/u.test(rightLower))
      ) {
        score -= 75;
      }

      const isNumWord = (w: string) =>
        /^\d+([.,/]\d+)?$/u.test(w) ||
        /^(?:un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|cientos|mil|miles|docenas?|decenas?|varios|varias|pocos|pocas)$/u.test(w);
      if (
        /^\d+([.,/]\d+)?$/u.test(leftStripped) &&
        /^(?:mmhg|km|kg|mg|ml|cm|mm|m|%|años?|mes(?:es)?|días?|horas?|minutos?|segundos?|veces|personas?|cristianos?|hermanos?|hermanas?|policías?|guardias?|reclusos?|bollos?)$/iu.test(
          rightLower,
        )
      ) {
        score -= 95;
      }
      if ((rightLower === "o" || rightLower === "u" || rightLower === "y") && (nextLower === "medio" || nextLower === "media") && (isNumWord(leftLower) || /^(?:año|años|mes|meses|día|días|hora|horas|metro|metros|kilo|kilos)$/u.test(leftLower))) {
        score -= 95;
      } else if ((rightLower === "o" || rightLower === "u" || rightLower === "y") && isNumWord(leftLower) && isNumWord(nextLower)) {
        score -= 95;
      }
      if ((leftLower === "y" || leftLower === "o" || leftLower === "u") && (rightLower === "medio" || rightLower === "media")) {
        score -= 95;
      }
      const isPostNominalNum =
        /^\d+$/u.test(leftLower) &&
        /^(?:volumen|vol|capítulo|cap|página|pág|parte|episodio|ep|número|año|día|mes|nivel|piso|celda|artículo|punto)$/u.test(
          prevLower,
        );
      const rightIsPrepOrVerb =
        /^(?:de|del|en|a|al|por|para|con|sin|sobre|tras|hasta|desde|hacia|entre|contra|bajo|es|son|era|eran|fue|fueron)$/u.test(
          rightLower,
        ) && !/^(?:las|los|el)$/u.test(prevLower);
      if (
        isNumWord(leftLower) &&
        !isPostNominalNum &&
        !rightIsPrepOrVerb &&
        !profile.clauseStarters.has(rightLower) &&
        rightLower !== "o" &&
        rightLower !== "u" &&
        rightLower !== "y"
      ) {
        score -= 75;
      }
      if (
        /^\d+$/u.test(rightLower) &&
        /^(?:volumen|vol|capítulo|cap|página|pág|parte|episodio|ep|número|año|día|mes|nivel|piso|celda|artículo)$/u.test(
          leftLower,
        )
      ) {
        score -= 90;
      }
      if (
        rightLower === "a" &&
        /^(?:dar|ir|volver|volvió|volvieron|empezar|empezó|empezaron|comenzar|comenzó|aprender|aprendió|llegar|llegó|llegaba|llegaron|pasar|pasó|ponerse|puso|salir|salió|fue|fueron|romper|rompí|rompió|echar|echó)$/u.test(
          leftLower,
        )
      ) {
        score -= 70;
      }
      if (
        leftLower === "a" &&
        /^(?:conocer|menudo|propósito|través|pesar|fin|excepción)$/u.test(rightLower)
      ) {
        score -= 85;
      }
      if (
        /^(?:ha|han|he|has|hemos|había|habían|hubiera|hubieran|haya|hayan|habría|habrían|fue|fueron|fui|fuera|fueran|fuese|fuesen|es|son|era|eran|está|están|estaba|estaban|ser|sido|siendo|viera|vio|veía|siguió|siguieron|seguir|continuó|continuaron|queda|quedan|quedó|quedaron|quedaba|quedaban|quedado)$/u.test(
          leftLower,
        ) &&
        /(?:ado|ada|ados|adas|ido|ida|idos|idas|ído|ída|ídos|ídas|to|ta|tos|tas|so|sa|sos|sas|cho|cha|chos|chas|ando|iendo)$/u.test(
          rightLower,
        )
      ) {
        score -= 75;
      }
      if (
        /^(?:poder|puede|pueden|podía|podían|pude|pudo|podría|podrías|podrían|querer|quiere|quieren|quería|querían|querría|soler|suele|suelen|solía|solían|deber|debe|deben|debía|debería|deberían|hacía|hacían)$/u.test(
          leftLower,
        ) &&
        /(?:ar|er|ir|arse|erse|irse|arme|erme|irme|arlo|erlo|irlo|arla|erla|irla)$/u.test(rightLower)
      ) {
        score -= 55;
      }
      if (
        /^(?:todo|toda|todos|todas|cualquier|algún|alguna|ningún|ninguna|muchos?|muchas?|pocos?|pocas?|varios?|varias?|otros?|otras?|mismo|misma|mismos|mismas|propio|propia|numerosos?|numerosas?|diversos?|diversas?|diferentes?|múltiples?|ciertos?|ciertas?|ambos|ambas|demás)$/u.test(
          leftLower,
        ) &&
        !profile.clauseStarters.has(rightLower) &&
        !/^(?:de|del|a|al|en|por|para|con|sin|es|son|era|eran|fue|fueron)$/u.test(rightLower) &&
        !isLikelySpanishFiniteVerb(rightLower, leftLower)
      ) {
        score -= 65;
      }
      score += scoreSpanishConstituencyBreak(tokens, splitIdx, hasPunctEnd);
      if (isSpanishPrepBeforeBookQuote) {
        score += 24;
      }
      score += scoreCorpusBoundary(tokens, splitIdx, spec.code) * 0.55;
    }
  }
  return score;
}

export function solveCitationSameScreen(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
): IndexBreakPlan {
  const n = tokens.length;
  const full = renderTokenSlice(tokens, 0, n, null, measurer.spec);
  const fullM = measurer.measure(full);
  if (n <= 1 || fullM <= measurer.singleLimit || (!full.includes('"') && !full.includes("“") && fullM <= measurer.softNoBreakLimit)) {
    return { screenEnds: [n], atSplits: [null] };
  }

  let bestIdx = Math.floor(n / 2);
  let bestScore = -1e9;
  const comfortableTitleMax = Math.round(measurer.singleLimit * 1.61); // ~74 for 46-char spec

  for (let i = 1; i < n; i += 1) {
    const left = renderTokenSlice(tokens, 0, i, null, measurer.spec);
    const right = renderTokenSlice(tokens, i, n, null, measurer.spec);
    const mL = measurer.measure(left);
    const mR = measurer.measure(right);
    const ratio = mR > 0 ? mL / mR : 99;

    let score = 0;
    const prevRaw = tokens[i - 1].text.trim();
    const startsQuote = /^["«„“「『]/u.test(tokens[i].text);
    const prevEndsColon = /[:：]$/u.test(prevRaw);
    const prevEndsComma = /[,，、・—]$/u.test(prevRaw);
    const prevEndsBookPeriod =
      /\.\s*$/u.test(prevRaw) &&
      !ABBREV_RE.test(`${prevRaw} `);
    const isVolRomanEnd = /^(?:I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII)\.\s*$/u.test(prevRaw);

    const isBookCommaBeforeQuote =
      startsQuote && prevEndsComma && mL >= 34 && mL <= comfortableTitleMax + 4;
    if ((startsQuote && mR <= comfortableTitleMax) || isBookCommaBeforeQuote) {
      // Standard citation split right before quoted essay/hymn title (even if essay title itself needs human ellipsis)
      score += 145;
    } else if (startsQuote) {
      score += 35;
    }

    if (prevEndsBookPeriod && !isVolRomanEnd && mL >= 28 && mL <= comfortableTitleMax && mR >= 16 && mR <= comfortableTitleMax + 6) {
      // Prefer splitting after full Book/Section title period ("Vol. VII. Sobre la búsqueda de la verdad.@Cómo perseguir...") over splitting right after "Vol. VII."
      score += 112;
    } else if (prevEndsBookPeriod && isVolRomanEnd && mL >= 20 && mL <= comfortableTitleMax && mR >= 18 && mR <= comfortableTitleMax + 6) {
      score += 72;
    } else if (prevEndsColon && mL <= comfortableTitleMax + 2) {
      score += 78;
    } else if (prevEndsBookPeriod && !isVolRomanEnd && mL >= 28 && mL <= comfortableTitleMax && mR >= 16) {
      // Even when unabbreviated essay title exceeds 80 chars, keep Book Title cleanly on Line 1 unless a short Punto/Digresión colon exists
      score += 88;
    } else if (prevEndsColon) {
      score += 24;
    } else if (prevEndsComma) {
      score += 36;
    }

    score += linguisticBreakBonus(tokens, i, measurer.spec);
    if (ratio >= measurer.minRatio && ratio <= measurer.maxRatio) score += 28;
    else if (!isBookCommaBeforeQuote) score -= 45;

    const maxSide = Math.max(mL, mR);
    if (maxSide > comfortableTitleMax) {
      score -= (maxSide - comfortableTitleMax) * (isBookCommaBeforeQuote ? 1.5 : 7.5);
    }
    score -= Math.abs(mL - mR) * 0.45;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return { screenEnds: [n], atSplits: [bestIdx] };
}

function findBestAtInsideRange(
  tokens: SubtitleToken[],
  start: number,
  end: number,
  measurer: SubtitleMeasurer,
  singleCapOverride?: number,
): { atIdx: number | null; valid: boolean; score: number } {
  const sliceStr = renderTokenSlice(tokens, start, end, null, measurer.spec);
  const totalM = measurer.measure(sliceStr);
  const cap = singleCapOverride ?? measurer.singleLimit;

  const jpHasInternalPeriod =
    Boolean(measurer.spec.isJapanese) && sliceStr.slice(0, -1).includes("。") && totalM >= 12;

  if (totalM <= measurer.singleLimit && !jpHasInternalPeriod) {
    // Neutral-positive score (NOT 100!) so K-screen DP doesn't chop phrases in half just to get two <=46 un-at'd screens
    return { atIdx: null, valid: true, score: 24 };
  }
  if (end - start < 2) {
    return { atIdx: null, valid: totalM <= cap, score: -500 };
  }

  const protectedSpans = findProtectedEmbeddedQuoteSpans(tokens, start, end, measurer);

  let bestIdx: number | null = null;
  let bestScore = -1e9;
  let bestValid = false;
  let bestLingScore = -1e9;
  const phraseCushionCap = measurer.spec.mode === "char" ? measurer.softNoBreakLimit + 1 : measurer.softNoBreakLimit;

  for (let k = start + 1; k < end; k += 1) {
    const candidate = renderTokenSlice(tokens, start, end, k, measurer.spec);
    const atPos = candidate.indexOf("@");
    const mL = measurer.measure(candidate.slice(0, atPos));
    const mR = measurer.measure(candidate.slice(atPos + 1));
    const ratio = mR > 0 ? mL / mR : 99;

    const splitsProtectedQuote = protectedSpans.some(([qStart, qEnd]) => k > qStart && k <= qEnd);
    const lingScore = linguisticBreakBonus(tokens, k, measurer.spec);
    const maxSide = Math.max(mL, mR);
    const minSide = Math.min(mL, mR);
    const esVocativeOrQuotePunct =
      measurer.spec.code === "es" &&
      totalM >= 50 &&
      /[,;:]$/u.test(tokens[k - 1].text.trim()) &&
      /^[¿¡"“«]/u.test(tokens[k].text.trim());
    const charPhraseCushion =
      measurer.spec.mode === "char" &&
      !measurer.spec.isJapanese &&
      singleCapOverride === undefined &&
      totalM <= measurer.doubleLimit &&
      maxSide <= phraseCushionCap &&
      minSide >= (esVocativeOrQuotePunct ? 12 : 18) &&
      lingScore >= (maxSide <= 48 && minSide >= 20 ? 16 : 22);
    const withinCap = (mL <= cap && mR <= cap) || charPhraseCushion;
    const prevRawK = tokens[k - 1].text.trim();
    const prevStrippedK = prevRawK.replace(/["”»’')\]」』）]+$/u, "");
    const isSentEndK =
      !ABBREV_RE.test(`${prevRawK} `) &&
      !isOrdinalNumberDot(prevRawK, tokens[k].text.trim(), measurer.spec) &&
      measurer.spec.sentenceEndChars.some((c) => c && prevStrippedK.endsWith(c));
    const isCommaBreakK = /[,;:\u2014\u2013]$/u.test(prevStrippedK);
    const esCommaRatioOk =
      measurer.spec.code === "es" &&
      isCommaBreakK &&
      minSide >= (esVocativeOrQuotePunct ? 12 : 15) &&
      ratio >= 0.31 &&
      ratio <= (esVocativeOrQuotePunct ? 3.25 : 3.2);
    const esSacredRatioOk =
      measurer.spec.code === "es" &&
      minSide >= 15 &&
      maxSide <= measurer.softNoBreakLimit &&
      ratio <= 3.18 &&
      /todopoderoso/iu.test(prevStrippedK);
    const esTooShort48Fragment = measurer.spec.code === "es" && totalM <= 48 && minSide < 15 && !isSentEndK;
    const withinRatio =
      !esTooShort48Fragment &&
      ((ratio >= measurer.minRatio && ratio <= measurer.maxRatio) || esCommaRatioOk || esSacredRatioOk);
    const minValidLingScore = singleCapOverride === undefined && measurer.spec.code === "es" ? -35 : -60;
    const valid = withinCap && withinRatio && !splitsProtectedQuote && lingScore >= minValidLingScore;

    let score = lingScore;
    // Never put same-screen '@' on a full sentence-ending period/question/exclamation inside a multi-screen split!
    if (!measurer.spec.isJapanese && !(start === 0 && end === tokens.length) && isSentEndK) {
      score -= 220;
    }
    // Across all standard 46/84 alphabet languages, discourage extreme asymmetric 1-screen splits (e.g. 10@40 "Certa manhã,@..." or 45@11 "...@is vervuld.")
    // when NOT opening direct speech or a direct vocative address ("Saudara-saudari,@...") so secondary balanced constituents win naturally!
    const isVocativeCommaK =
      isCommaBreakK &&
      mL >= 15 &&
      /^(?:saudara-saudari|teman-teman|rekan-rekan|bapak-ibu|hermanos|brothers|fratelli|frères|irmãos|brüder)/iu.test(
        sliceStr.trim(),
      );
    if (
      measurer.spec.mode === "char" &&
      !measurer.spec.isJapanese &&
      measurer.singleLimit >= 44 &&
      !isSentEndK
    ) {
      if (isVocativeCommaK) {
        score += 18;
      } else if (mL <= 16 && mR >= 31 && !/^[¿¡"“«„]/u.test(tokens[k].text.trim())) {
        score -= mL <= 12 && mR >= 35 ? 44 : 32;
      } else if (mR <= 13 && mL >= 34) {
        score -= 32;
      }
    }
    const idealDiff = mR - mL;
    if (idealDiff >= -4 && idealDiff <= 14) score += 5;
    score -= Math.abs(mL - mR) * 0.25;

    if (splitsProtectedQuote) score -= 280;
    if (!(mL <= cap && mR <= cap)) {
      if (charPhraseCushion) {
        const isMajorSyntacticCushion =
          (isCommaBreakK && mL >= 18 && mR >= 18 && maxSide <= phraseCushionCap) ||
          (measurer.spec.code === "es" && maxSide <= 48 && minSide >= 20 && lingScore >= 30);
        if (mL <= 17 && mR > cap && !/^[¿¡"“«„]/u.test(tokens[k].text.trim())) {
          score -= 94 + (maxSide - cap) * 6;
        } else if (isMajorSyntacticCushion) {
          score -= 10 + (maxSide - cap) * 6;
        } else {
          score -= (measurer.spec.code === "es" ? 46 : 64) + (maxSide - cap) * 8;
        }
      } else {
        score -= 400 + Math.max(0, mL - cap, mR - cap) * 20;
      }
    }
    if (!withinRatio) score -= 220;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = k;
      bestValid = valid;
      bestLingScore = lingScore;
    }
  }

  // Per《2字幕检查流程》Line 28: 47-49 without internal punctuation may stay unbroken ONLY when no valid semantic break exists
  // (or in Spanish when 47-48 chars would require a choppy <18-char side OR a negative-lingScore phrase-ripping split like "dolor@de estómago")
  const hasInternalPunct = /[,;:?!.\u2014\u2013、，；：।။។؟]/u.test(sliceStr.slice(0, -2));
  const bestMinSide =
    bestIdx !== null
      ? (() => {
          const c = renderTokenSlice(tokens, start, end, bestIdx, measurer.spec);
          const p = c.indexOf("@");
          return Math.min(measurer.measure(c.slice(0, p)), measurer.measure(c.slice(p + 1)));
        })()
      : 0;
  const isFullSingleScreen = start === 0 && end === tokens.length;
  const hasMidSentenceStop = !measurer.spec.isJapanese && findIndependentSentenceSplits(tokens, measurer).length > 0;
  if (
    isFullSingleScreen &&
    !hasMidSentenceStop &&
    ((totalM <= measurer.softNoBreakLimit &&
      ((measurer.spec.mode === "char" &&
        (!bestValid || (measurer.singleLimit >= 44 && (bestMinSide < 16 || (totalM <= 48 && bestLingScore < -5))))) ||
        (measurer.spec.mode !== "char" && !hasInternalPunct && !bestValid))) ||
      (measurer.spec.code === "es" && totalM <= 54 && !bestValid && bestMinSide < 12))
  ) {
    return { atIdx: null, valid: true, score: 18 };
  }

  // If 68..84 screen has no <=46 clean split (e.g. long proper noun / fixed phrase), allow slight 1-4 char single-line cushion
  if (!bestValid && singleCapOverride === undefined && totalM <= measurer.doubleLimit) {
    const cushioned = findBestAtInsideRange(tokens, start, end, measurer, phraseCushionCap);
    if (cushioned.valid && cushioned.atIdx !== null) {
      return { atIdx: cushioned.atIdx, valid: true, score: cushioned.score - 25 };
    }
  }

  return { atIdx: bestIdx, valid: bestValid, score: bestScore };
}

export function solveOptimalBreakDeterministic(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
  rowCtx?: RowBreakContext,
): IndexBreakPlan {
  const n = tokens.length;
  if (n === 0) return { screenEnds: [], atSplits: [] };

  const fullText = renderTokenSlice(tokens, 0, n, null, measurer.spec);
  const totalM = measurer.measure(fullText);

  if (totalM <= measurer.singleLimit && !(measurer.spec.isJapanese && fullText.slice(0, -1).includes("。"))) {
    return { screenEnds: [n], atSplits: [null] };
  }

  // Exact recurring program boilerplate (trained strictly from >=3 distinct episodes)
  const boilerplate = lookupBoilerplateScreens(fullText, measurer.spec);
  if (boilerplate && boilerplate.length >= 1) {
    const bpEnds: number[] = [];
    const bpAts: Array<number | null> = [];
    let cursor = 0;
    let ok = true;
    for (const sc of boilerplate) {
      const parts = sc.split("@");
      if (parts.length > 2) {
        ok = false;
        break;
      }
      if (parts.length === 1) {
        const seg = tokenizeSubtitle(parts[0].trim(), measurer.spec);
        if (!seg.length || cursor + seg.length > n) {
          ok = false;
          break;
        }
        cursor += seg.length;
        bpEnds.push(cursor);
        bpAts.push(null);
      } else {
        const lt = tokenizeSubtitle(parts[0].trim(), measurer.spec);
        const rt = tokenizeSubtitle(parts[1].trim(), measurer.spec);
        if (!lt.length || !rt.length || cursor + lt.length + rt.length > n) {
          ok = false;
          break;
        }
        bpAts.push(cursor + lt.length);
        cursor += lt.length + rt.length;
        bpEnds.push(cursor);
      }
    }
    if (ok && cursor === n && bpEnds.length >= 1) {
      return { screenEnds: bpEnds, atSplits: bpAts, compactSameScreen: bpEnds.length === 1 };
    }
  }

  // Per《2字幕检查流程》Line 13: Two independent sentences separated by period/question/exclamation should split into 2 screens instead of '.@'
  // Exception in Spanish: <60 chars rapid two-sentence lines OR <=70 chars single-quote enclosed direct speech ("¿...?@¿...?".) stay on 1 screen
  const sentenceSplits = findIndependentSentenceSplits(tokens, measurer);
  const majorClauseSplits = findMajorClauseSplits(tokens, measurer);
  const isSingleEnclosedQuote =
    /^["“«']/u.test(fullText.trim()) && /["”»'][.?!…]*$/u.test(fullText.trim()) && totalM <= 70;
  const preferTwoScreenForTwoSentences =
    !measurer.spec.isJapanese &&
    !isSingleEnclosedQuote &&
    totalM >= (measurer.spec.code === "es" ? 60 : measurer.softNoBreakLimit + 1) &&
    totalM <= measurer.doubleLimit &&
    sentenceSplits.length > 0;
  const oneScreenPreview =
    totalM <= measurer.doubleLimit ? findBestAtInsideRange(tokens, 0, n, measurer) : null;
  const oneScreenHonorsSemiColon =
    oneScreenPreview?.valid &&
    oneScreenPreview.atIdx !== null &&
    majorClauseSplits.includes(oneScreenPreview.atIdx);
  const preferEarlyTwoScreenClause =
    !measurer.spec.isJapanese &&
    totalM >= measurer.earlySplitMin &&
    totalM <= measurer.doubleLimit &&
    majorClauseSplits.length > 0 &&
    !(measurer.spec.code === "es" && oneScreenHonorsSemiColon);

  // Spanish Major Comma & Cross-Column Pacing Law (75..84):
  // 1) If a major comma clause (left>=18 or right>=22) cannot hold '@' because the other side >49, split into 2 screens;
  // 2) If cross-column duration >= 5.0s AND Chinese/English source has >=1 mid-sentence clause comma AND 2-screen split hits a clean clause boundary, split into 2 screens!
  let preferSpanishCommaSplit = false;
  if (
    measurer.spec.code === "es" &&
    totalM >= 75 &&
    totalM <= measurer.doubleLimit &&
    oneScreenPreview
  ) {
    const esProfile = getLanguageGrammarProfile("es");
    const atTok = oneScreenPreview.atIdx;
    const atIsPunct =
      atTok !== null &&
      atTok > 0 &&
      /[,;:\u2014\u2013]$/u.test(tokens[atTok - 1].text.trim().replace(/["”»’')]+$/u, ""));
    if (!atIsPunct) {
      for (let i = 1; i < n; i += 1) {
        const prevTxt = tokens[i - 1].text.trim().replace(/["”»’')]+$/u, "");
        const prevLow = prevTxt.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
        if (!prevTxt.endsWith(",") || esProfile.bareConjBeforeComma.has(prevLow)) continue;
        const nextRaw = tokens[i].text.trim();
        const nextLow = nextRaw.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
        const isStrongClauseComma =
          /^[¿¡]/u.test(nextRaw) || /^(?:pero|sino|donde|dónde|aunque|mientras)$/u.test(nextLow);
        const mL = measurer.measure(renderTokenSlice(tokens, 0, i, null, measurer.spec));
        const mR = measurer.measure(renderTokenSlice(tokens, i, n, null, measurer.spec));
        if (
          ((mL >= 18 && mR > measurer.softNoBreakLimit) || (mR >= 22 && mL > measurer.softNoBreakLimit)) &&
          (isStrongClauseComma || oneScreenPreview.score < 14)
        ) {
          preferSpanishCommaSplit = true;
          break;
        }
      }
    }
    const dur = rowCtx?.durationSec ?? 0;
    const zhClauses = rowCtx?.zhMidClauses ?? 0;
    if (!preferSpanishCommaSplit && !atIsPunct && totalM >= 80 && dur >= 5.0 && zhClauses >= 1) {
      const twoTry = solveKScreenSplit(tokens, measurer, 2);
      const spTok = twoTry.screenEnds[0] ?? 0;
      if (twoTry.allValid && spTok > 0 && spTok < n) {
        const s1M = measurer.measure(renderTokenSlice(tokens, 0, spTok, null, measurer.spec));
        const s2M = measurer.measure(renderTokenSlice(tokens, spTok, n, null, measurer.spec));
        if (s1M >= 25 && s2M >= 25 && linguisticBreakBonus(tokens, spTok, measurer.spec) >= 30) {
          preferSpanishCommaSplit = true;
        }
      }
    }
  }

  if (
    totalM <= measurer.doubleLimit &&
    !preferTwoScreenForTwoSentences &&
    !preferEarlyTwoScreenClause &&
    !preferSpanishCommaSplit
  ) {
    const oneScreen = oneScreenPreview ?? findBestAtInsideRange(tokens, 0, n, measurer);
    if (oneScreen.valid || totalM < measurer.earlySplitMin - 6) {
      return { screenEnds: [n], atSplits: [oneScreen.atIdx] };
    }
  }

  // Approved 85..91 compact same-screen rule: when @前 <= singleLimit(+cushion) && @后 <= singleLimit(+cushion)
  // with no mid-sentence end punctuation or major ;/: clause break, keep on 1 screen if splitting would be choppy
  // OR if '@' itself lands cleanly on the comma/clause break!
  if (
    !measurer.spec.isJapanese &&
    totalM > measurer.doubleLimit &&
    totalM <= measurer.compactSameScreenLimit &&
    sentenceSplits.length === 0 &&
    majorClauseSplits.length === 0
  ) {
    const strictOne = findBestAtInsideRange(tokens, 0, n, measurer);
    if (strictOne.valid && strictOne.atIdx !== null) {
      const cand = renderTokenSlice(tokens, 0, n, strictOne.atIdx, measurer.spec);
      const candMetrics = measurer.analyzeScreen(cand);
      const bothStrict46 =
        (candMetrics.measuredBeforeAt ?? 999) <= measurer.singleLimit &&
        (candMetrics.measuredAfterAt ?? 999) <= measurer.singleLimit;
      const maxAllowedSide = measurer.spec.code === "es" ? measurer.softNoBreakLimit : measurer.singleLimit;
      const withinCompactCap =
        (candMetrics.measuredBeforeAt ?? 999) <= maxAllowedSide &&
        (candMetrics.measuredAfterAt ?? 999) <= maxAllowedSide;
      if (withinCompactCap && !candMetrics.ratioOutOfBounds) {
        const twoPlan = solveKScreenSplit(tokens, measurer, 2);
        let p = 0;
        const minSeg = Math.min(
          ...twoPlan.screenEnds.map((end) => {
            const m = measurer.measure(renderTokenSlice(tokens, p, end, null, measurer.spec));
            p = end;
            return m;
          }),
        );
        const splitTok = twoPlan.screenEnds[0] ?? 0;
        const splitHasComma =
          splitTok > 0 && /[,，、—\u2013]$/u.test(tokens[splitTok - 1].text.replace(/["”»’')]+$/u, ""));
        const splitNextLow =
          splitTok > 0 && splitTok < n
            ? tokens[splitTok].text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase()
            : "";
        const isAdversativeComma = splitHasComma && /^(?:pero|sino|donde|dónde|aunque)$/u.test(splitNextLow);
        const atLandsOnComma =
          strictOne.atIdx > 0 &&
          /[,，、—\u2013]$/u.test(tokens[strictOne.atIdx - 1].text.replace(/["”»’')]+$/u, ""));
        const atLingBonus = linguisticBreakBonus(tokens, strictOne.atIdx, measurer.spec);

        if (measurer.spec.code === "es") {
          // Semantic Completeness First (85..89):
          // When a single coherent sentence (no mid-sentence end punctuation, no adversative ', pero/sino/aunque')
          // has a clean syntactic '@' break where BOTH sides fit <= singleLimit (e.g. 44@43), keep the complete thought on 1 screen!
          if (
            !isAdversativeComma &&
            atLingBonus >= 14 &&
            (((bothStrict46 ||
              ((candMetrics.measuredBeforeAt ?? 999) <= 48 &&
                (candMetrics.measuredAfterAt ?? 999) <= 48 &&
                atLingBonus >= 16)) &&
              totalM <= 89) ||
              (atLandsOnComma && totalM <= 90) ||
              (!splitHasComma && minSeg < 35 && totalM <= 89))
          ) {
            return { screenEnds: [n], atSplits: [strictOne.atIdx], compactSameScreen: true };
          }
        } else {
          // Across all other 46/84 languages (id, pt, fr, it, ro, de, pl, sr, bg, nl, hu...):
          // Keep compact 85..89 single-clause sentences on 1 screen whenever BOTH halves fit strictly <= singleLimit (e.g. 41@43, 44@44, 45@41)
          // and either (a) no internal comma/dash exists (preventing choppy 13-char stubs like "aku berbohong"), OR
          // (b) '@' itself lands cleanly on the comma without an adversative clause, OR
          // (c) splitting into 2 screens would leave a short <26-char stub screen.
          const hasAnyInternalCommaOrDash = /[,，、\u2014\u2013]/u.test(fullText.slice(0, -2));
          const isStrongAdversative =
            splitHasComma &&
            /^(?:tetapi|melainkan|namun|sedangkan|mas|porém|contudo|mais|ma|dar|însă|aber|jedoch|sondern|ale|ali|но|ама)$/u.test(
              splitNextLow,
            );
          if (
            bothStrict46 &&
            totalM <= 89 &&
            !isStrongAdversative &&
            (!hasAnyInternalCommaOrDash || atLandsOnComma || minSeg < 26)
          ) {
            return { screenEnds: [n], atSplits: [strictOne.atIdx], compactSameScreen: true };
          }
        }
      }
    }
  }

  const maxScreens = Math.min(
    n,
    Math.max(2, Math.ceil(totalM / (measurer.doubleLimit * 0.75)) + (sentenceSplits.length > 0 ? 1 : 0)),
  );
  for (let screenCount = 2; screenCount <= maxScreens; screenCount += 1) {
    const plan = solveKScreenSplit(tokens, measurer, screenCount);
    if (plan.allValid || screenCount === maxScreens) {
      return { screenEnds: plan.screenEnds, atSplits: plan.atSplits };
    }
  }

  const fallbackOne = findBestAtInsideRange(tokens, 0, n, measurer);
  return { screenEnds: [n], atSplits: [fallbackOne.atIdx] };
}

export interface SyntacticBreakCandidate {
  label: string;
  plan: IndexBreakPlan;
  preview: string;
}

/**
 * Generates up to 3 structurally legal, distinct syntactic break candidates from Scheme B
 * so Scheme A (AI reranker) can compare exact constituent boundaries without arithmetic errors.
 */
export function generateTopBreakCandidates(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
  rowCtx?: RowBreakContext,
): SyntacticBreakCandidate[] {
  const n = tokens.length;
  if (n < 2) return [];

  const renderPlanPreview = (plan: IndexBreakPlan): string => {
    let p = 0;
    return plan.screenEnds
      .map((end, idx) => {
        const s = renderTokenSlice(tokens, p, end, plan.atSplits[idx] ?? null, measurer.spec);
        p = end;
        return s;
      })
      .join(" || ");
  };

  const candidates: SyntacticBreakCandidate[] = [];
  const seen = new Set<string>();
  const addCand = (label: string, plan: IndexBreakPlan) => {
    const preview = renderPlanPreview(plan);
    if (!seen.has(preview)) {
      seen.add(preview);
      candidates.push({ label, plan, preview });
    }
  };

  // Candidate 1: Primary Scheme-B syntactic + cross-column plan
  const primary = solveOptimalBreakDeterministic(tokens, measurer, rowCtx);
  addCand("句法主选", primary);

  const totalM = measurer.measure(renderTokenSlice(tokens, 0, n, null, measurer.spec));

  // Candidate 2: Alternate 1-screen syntactic break (if totalM <= compactSameScreenLimit)
  if (totalM <= measurer.compactSameScreenLimit) {
    let bestAltIdx: number | null = null;
    let bestAltScore = -1e9;
    const primAt = primary.screenEnds.length === 1 ? primary.atSplits[0] : null;
    for (let k = 1; k < n; k += 1) {
      if (k === primAt) continue;
      const cand = renderTokenSlice(tokens, 0, n, k, measurer.spec);
      const atPos = cand.indexOf("@");
      const mL = measurer.measure(cand.slice(0, atPos));
      const mR = measurer.measure(cand.slice(atPos + 1));
      const ratio = mR > 0 ? mL / mR : 99;
      const ls = linguisticBreakBonus(tokens, k, measurer.spec);
      if (
        mL <= measurer.softNoBreakLimit &&
        mR <= measurer.softNoBreakLimit &&
        Math.min(mL, mR) >= 15 &&
        ratio >= 0.31 &&
        ratio <= 3.2 &&
        ls >= 0
      ) {
        const sc = ls - Math.abs(mL - mR) * 0.25;
        if (sc > bestAltScore) {
          bestAltScore = sc;
          bestAltIdx = k;
        }
      }
    }
    if (bestAltIdx !== null) {
      addCand("单屏备选切点", {
        screenEnds: [n],
        atSplits: [bestAltIdx],
        compactSameScreen: totalM > measurer.doubleLimit,
      });
    }
  }

  // Candidate 3: 2-screen clause split (when 70..120 chars and primary was 1-screen, or alternate 2-screen)
  if (totalM >= 70 && totalM <= 150) {
    const two = solveKScreenSplit(tokens, measurer, 2);
    if (two.allValid) {
      addCand("双屏分句备选", { screenEnds: two.screenEnds, atSplits: two.atSplits });
    }
  }

  return candidates.slice(0, 3);
}

function solveKScreenSplit(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
  kScreens: number,
): { screenEnds: number[]; atSplits: Array<number | null>; allValid: boolean; score: number } {
  const n = tokens.length;
  const dp: number[][] = Array.from({ length: kScreens + 1 }, () => Array(n + 1).fill(-1e12));
  const parentPos: number[][] = Array.from({ length: kScreens + 1 }, () => Array(n + 1).fill(0));
  const chosenAt: Array<Array<number | null>> = Array.from({ length: kScreens + 1 }, () =>
    Array(n + 1).fill(null),
  );
  const segValid: boolean[][] = Array.from({ length: kScreens + 1 }, () => Array(n + 1).fill(false));

  dp[0][0] = 0;
  const targetPerScreen = measurer.measure(renderTokenSlice(tokens, 0, n, null, measurer.spec)) / kScreens;

  const internalSentenceSplits = !measurer.spec.isJapanese ? findIndependentSentenceSplits(tokens, measurer) : [];
  const internalSemiSplits =
    measurer.spec.code === "es"
      ? findMajorClauseSplits(tokens, measurer).filter((sp) => /;\s*$/u.test(tokens[sp - 1].text.trim()))
      : [];

  for (let s = 1; s <= kScreens; s += 1) {
    for (let end = s; end <= n - (kScreens - s); end += 1) {
      const startMin = s === 1 ? 0 : s - 1;
      const startMax = s === 1 ? 0 : end - 1;
      for (let start = startMin; start <= startMax; start += 1) {
        if (dp[s - 1][start] <= -1e11) continue;
        const segText = renderTokenSlice(tokens, start, end, null, measurer.spec);
        const segM = measurer.measure(segText);
        const inner = findBestAtInsideRange(tokens, start, end, measurer);
        let boundaryBonus = start > 0 ? linguisticBreakBonus(tokens, start, measurer.spec) * 2.3 : 0;
        const hasUnsplitSentenceInside = internalSentenceSplits.some((sp) => sp > start && sp < end);
        if (hasUnsplitSentenceInside) {
          boundaryBonus -= 220;
        }
        const hasUnsplitSemiInside = internalSemiSplits.some((sp) => sp > start && sp < end);
        if (hasUnsplitSemiInside) {
          boundaryBonus -= 135;
        }
        const startsAfterFullStop = start > 0 && internalSentenceSplits.includes(start);
        if (startsAfterFullStop) {
          boundaryBonus += 140;
        }
        const protectedScreenSpans = findProtectedEmbeddedQuoteSpans(tokens, 0, n, measurer);
        const splitsProtectedSpan = protectedScreenSpans.some(([qS, qE]) => start > qS && start <= qE);
        if (splitsProtectedSpan) {
          boundaryBonus -= 280;
        }
        if (measurer.spec.code === "id" && start > 0) {
          const prevWordRaw = tokens[start - 1].text.trim();
          const prevStripped = prevWordRaw.replace(/["”»’')\]」』）]+$/u, "");
          const prevLow = prevWordRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
          if (!ABBREV_RE.test(`${prevWordRaw} `) && measurer.spec.sentenceEndChars.some((c) => c && prevStripped.endsWith(c))) {
            boundaryBonus += 85;
          } else if (/[:;]$/u.test(prevStripped)) {
            boundaryBonus += 65;
          }
          // Empirical Indonesian law (23:2): reporting/cognitive verb + bahwa ends Screen 1 cleanly ("Saya hanya berpikir bahwa || ...")
          const segPrevStart = s === 1 ? 0 : parentPos[s - 1][start];
          const prevSegM = measurer.measure(renderTokenSlice(tokens, segPrevStart, start, null, measurer.spec));
          if (prevLow === "bahwa" && prevSegM >= 15 && prevSegM <= 46) {
            boundaryBonus += 36;
          }
          if (
            segPrevStart === 0 &&
            prevSegM >= 15 &&
            prevSegM <= 45 &&
            prevWordRaw.endsWith(",") &&
            !getLanguageGrammarProfile("id").bareConjBeforeComma.has(prevLow)
          ) {
            boundaryBonus += 24;
          }
        }
        if (measurer.spec.code === "es" && start > 0) {
          const prevWordRaw = tokens[start - 1].text.trim();
          const prevStripped = prevWordRaw.replace(/["”»’')\]」』）]+$/u, "");
          const prevLow = prevWordRaw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
          const curLow = tokens[start].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
          // Strongly reward splitting screens at independent sentence boundaries (. ? !) and major clause (; :) boundaries
          if (!ABBREV_RE.test(`${prevWordRaw} `) && measurer.spec.sentenceEndChars.some((c) => c && prevStripped.endsWith(c))) {
            boundaryBonus += 85;
          } else if (/[:;]$/u.test(prevStripped)) {
            boundaryBonus += 65;
          }
          // Do not split number enumerations ("de tres, || cinco o diez años") across screens
          if (
            prevWordRaw.endsWith(",") &&
            /^(?:un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)$/u.test(prevLow) &&
            /^(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)$/u.test(curLow)
          ) {
            boundaryBonus -= 120;
          }
          const prevPrevLow =
            start >= 2 ? tokens[start - 2].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase() : "";
          // Never strand a bare subordinating conjunction or proclitic preposition (including bare 'que') at the end of a screen
          if (
            !/[,;:.?!]$/u.test(prevWordRaw) &&
            (/^(?:cuando|porque|donde|dónde|mientras|si|aunque|como|que)$/u.test(prevLow) ||
              getLanguageGrammarProfile("es").nonFinalWords.has(prevLow))
          ) {
            boundaryBonus -= 145;
          }
          // Semantic Completeness across Screen Boundaries ('||'):
          // 1) Strongly penalize ripping [Noun/Indefinite + 'de/del' + Modifier] across two different screens (e.g. "a la realización || de tu deber", "algunos || de esos")
          if (
            !/[,;:.?!]$/u.test(prevWordRaw) &&
            (curLow === "de" || curLow === "del") &&
            prevLow.length >= 3 &&
            !isLikelySpanishFiniteVerb(prevLow, prevPrevLow) &&
            !ES_ADVERBS_AND_CONJ.has(prevLow)
          ) {
            boundaryBonus -= 52;
          }
          // 1b) Penalize tearing a short restrictive relative clause ('Noun || que Dios desea.') onto a tiny <=24-char trailing screen
          if (!/[,;:.?!]$/u.test(prevWordRaw) && curLow === "que" && segM <= 24) {
            boundaryBonus -= 68;
          }
          // 2) Penalize splitting coordinated bare infinitives governed by an earlier preposition across screens ("por ser capaz de dar seguimiento || y apoyar...")
          const nextAfterCurLow =
            start + 1 < end
              ? tokens[start + 1].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase()
              : "";
          if (
            !/[,;:.?!]$/u.test(prevWordRaw) &&
            (curLow === "y" || curLow === "e" || curLow === "o") &&
            /(?:ar|er|ir|arse|erse|irse|arlo|erlo|irlo|arlos|erlos|irlos)$/u.test(nextAfterCurLow)
          ) {
            boundaryBonus -= 38;
          }
          // 3) Reward major causal/purpose/complement PP & clause boundaries across screens ("...era increíble || por ser capaz de...", "...todas tus fuerzas || a la realización de...")
          if (
            (/^(?:por|para|sin|porque|aunque|mientras|cuando|donde|dónde)$/u.test(curLow) ||
              (curLow === "a" && /^(?:la|el|los|las)$/u.test(nextAfterCurLow))) &&
            hasSpanishVerbalNucleus(tokens, s === 1 ? 0 : parentPos[s - 1][start], start, isLikelySpanishFiniteVerb)
          ) {
            boundaryBonus += 28;
          }
          // Avoid ending a screen with mid-screen "y, <parenthetical>," before its verb appears on the next screen
          const segPrevStart = s === 1 ? 0 : parentPos[s - 1][start];
          for (let t = Math.max(segPrevStart + 2, start - 6); t < start; t += 1) {
            const tw = tokens[t].text.trim();
            const tl = tw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
            if (tw.endsWith(",") && /^(?:y|e|o|u|pero|sino)$/u.test(tl)) {
              let verbAfter = false;
              for (let u = t + 1; u < start; u += 1) {
                const uw = tokens[u].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
                const up = tokens[u - 1].text.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
                if (isLikelySpanishFiniteVerb(uw, up)) verbAfter = true;
              }
              if (!verbAfter) boundaryBonus -= 85;
            }
          }

          // Discourse & Constituency Screen-Split Laws:
          // (A) Fronted Temporal/Conditional/Topic Opener ("A la hora de dormir, || ...") & 2-line Fronted Subordinate Clause ("Más tarde, al escuchar... Bobby, || obtuve...")
          const prevSegM = measurer.measure(renderTokenSlice(tokens, segPrevStart, start, null, measurer.spec));
          const firstTokLow = tokens[segPrevStart].text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
          const secondTokLow =
            segPrevStart + 1 < start
              ? tokens[segPrevStart + 1].text.trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase()
              : "";
          const startsWithFrontedSubord =
            /^(?:cuando|mientras|si|aunque|como|al|tras|después|antes|para|sin)$/u.test(firstTokLow) ||
            (firstTokLow === "más" && secondTokLow === "tarde") ||
            (firstTokLow === "en" && /^(?:aquel|ese|este)$/u.test(secondTokLow));
          if (
            segPrevStart === 0 &&
            prevWordRaw.endsWith(",") &&
            !getLanguageGrammarProfile("es").bareConjBeforeComma.has(prevLow)
          ) {
            if (prevSegM >= 15 && prevSegM <= 42) {
              boundaryBonus += 24;
            } else if (prevSegM >= 43 && prevSegM <= 78 && segM >= 18 && startsWithFrontedSubord) {
              boundaryBonus += 34;
            }
          }
          // (B) Penalize predicate-less dangling tail modifiers on the final screen ("... || justo al lado del baño.")
          if (
            s === kScreens &&
            segM <= 30 &&
            !startsAfterFullStop &&
            !hasSpanishVerbalNucleus(tokens, start, end, isLikelySpanishFiniteVerb)
          ) {
            boundaryBonus -= 28;
          }
          // (C) Root Coordinate Clause Boundary ("Main Clause 1 (with verb, NOT an unclosed subordinate clause) || y/pero/sino/ni + Clause 2")
          let hasUnclosedSubord = false;
          for (let u = segPrevStart; u < start; u += 1) {
            const uw = tokens[u].text.trim();
            const ul = uw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
            if (/^(?:cuando|mientras|si|aunque|como|dado)$/u.test(ul) || (u === segPrevStart && ul === "al")) {
              hasUnclosedSubord = true;
            }
            if (uw.endsWith(",") && u > segPrevStart + 1) {
              hasUnclosedSubord = false;
            }
          }
          if (
            !hasUnclosedSubord &&
            !/[,;:.?!]$/u.test(prevWordRaw) &&
            /^(?:y|e|o|ni|pero|sino)$/u.test(curLow) &&
            linguisticBreakBonus(tokens, start, measurer.spec) >= 28 &&
            hasSpanishVerbalNucleus(tokens, segPrevStart, start, isLikelySpanishFiniteVerb) &&
            hasSpanishVerbalNucleus(tokens, start, end, isLikelySpanishFiniteVerb)
          ) {
            boundaryBonus += 34;
          }
        }
        // Meaning completeness outweighs mechanical character-length averaging across screens (allows natural 34 || 80 splits!)
        const balanceWeight = startsAfterFullStop && segM >= 14 ? 0.02 : measurer.spec.code === "es" ? 0.05 : 0.3;
        const balancePenalty = Math.abs(segM - targetPerScreen) * balanceWeight;
        const segBoundedByComma =
          (start > 0 && /[,;:.?!]$/u.test(tokens[start - 1].text.trim().replace(/["”»’')]+$/u, ""))) ||
          (end < n && /[,;:.?!]$/u.test(tokens[end - 1].text.trim().replace(/["”»’')]+$/u, "")));
        const effectiveDoubleMax =
          measurer.spec.code === "es" && segBoundedByComma && inner.valid
            ? measurer.compactSameScreenLimit - 2
            : measurer.doubleLimit;
        const overDoublePenalty = segM > effectiveDoubleMax ? 400 + (segM - effectiveDoubleMax) * 35 : 0;
        const isTagOrNewSentenceScreen =
          measurer.spec.code === "es" &&
          ((s === kScreens &&
            start > 0 &&
            tokens[start - 1].text.trim().endsWith(",") &&
            /^[¿¡]/u.test(tokens[start].text.trim()) &&
            segM >= 10) ||
            (startsAfterFullStop && segM >= 14));
        const shortScreenPenalty =
          isTagOrNewSentenceScreen
            ? 0
            : !measurer.spec.isJapanese && measurer.singleLimit >= 44 && segM < 15 && !startsAfterFullStop
              ? 140 + (15 - segM) * 35
              : segM < 13
                ? (13 - segM) * 18
                : !measurer.spec.isJapanese && measurer.singleLimit >= 44 && s === kScreens && segM < 22 && !startsAfterFullStop
                  ? (22 - segM) * 2.2
                  : 0;

        const totalScore =
          dp[s - 1][start] +
          inner.score +
          boundaryBonus -
          balancePenalty -
          overDoublePenalty -
          shortScreenPenalty;

        const startLingOk = start === 0 || linguisticBreakBonus(tokens, start, measurer.spec) > -60;
        if (totalScore > dp[s][end]) {
          dp[s][end] = totalScore;
          parentPos[s][end] = start;
          chosenAt[s][end] = inner.atIdx;
          segValid[s][end] =
            (s === 1 ? true : segValid[s - 1][start]) &&
            startLingOk &&
            !hasUnsplitSentenceInside &&
            inner.valid &&
            segM <= effectiveDoubleMax;
        }
      }
    }
  }

  const screenEnds: number[] = [];
  const atSplits: Array<number | null> = [];
  let cur = n;
  for (let s = kScreens; s >= 1; s -= 1) {
    screenEnds.unshift(cur);
    atSplits.unshift(chosenAt[s][cur]);
    cur = parentPos[s][cur];
  }

  return {
    screenEnds,
    atSplits,
    allValid: segValid[kScreens][n],
    score: dp[kScreens][n],
  };
}

/**
 * Normalizes minor AI token-indexing conventions (such as inclusive N-1 screenEnds or
 * screen-relative atSplits) so valid semantic multi-screen splits are never needlessly discarded.
 */
function normalizeIncomingPlan(n: number, plan: IndexBreakPlan): IndexBreakPlan | null {
  if (!Array.isArray(plan.screenEnds) || plan.screenEnds.length < 1) return null;
  let ends = plan.screenEnds.map((v) => Math.trunc(Number(v)));
  if (ends.some((v) => !Number.isFinite(v))) return null;

  const strictlyIncreasing = ends.every((v, idx) => (idx === 0 ? v >= 0 : v > ends[idx - 1]));
  if (!strictlyIncreasing) return null;

  // Common LLM off-by-one: returning 0-based inclusive end token indices (ending at n - 1 instead of n)
  if (ends[ends.length - 1] === n - 1 && ends[0] >= 0) {
    ends = ends.map((v) => v + 1);
  } else if (ends[ends.length - 1] !== n && ends.length >= 2 && ends[ends.length - 2] < n) {
    ends = [...ends.slice(0, -1), n];
  }

  if (ends[0] <= 0 || ends[ends.length - 1] !== n || ends.some((v, idx) => (idx > 0 ? v <= ends[idx - 1] : false))) {
    return null;
  }

  let prev = 0;
  const normAts = ends.map((end, idx) => {
    const raw = plan.atSplits?.[idx] ?? null;
    let resolved: number | null = null;
    if (typeof raw === "number" && Number.isInteger(raw)) {
      if (raw > prev && raw < end) {
        resolved = raw;
      } else if (idx > 0 && raw > 0 && prev + raw > prev && prev + raw < end) {
        // Screen-relative index -> global token index
        resolved = prev + raw;
      }
    }
    prev = end;
    return resolved;
  });

  return {
    screenEnds: ends,
    atSplits: normAts,
    compactSameScreen: plan.compactSameScreen,
  };
}

export function evaluateAndFinalizePlan(
  sourceRowIndex: number,
  category: SubtitleRowCategory,
  tokens: SubtitleToken[],
  plan: IndexBreakPlan,
  measurer: SubtitleMeasurer,
  usedAi: boolean,
): ProcessedSubtitleRow {
  const n = tokens.length;
  const fullText = renderTokenSlice(tokens, 0, n, null, measurer.spec);
  const fullM = measurer.measure(fullText);

  const normalized = normalizeIncomingPlan(n, plan);
  let safePlan = normalized ?? solveOptimalBreakDeterministic(tokens, measurer);
  let effectiveUsedAi = normalized ? usedAi : false;

  // Guard 1: <= earlySplitMin (72) without independent sentences or colon/semicolon should stay on 1 screen
  if (category === "needs_break" && safePlan.screenEnds.length > 1 && fullM <= measurer.doubleLimit) {
    const hasTwoSent =
      findIndependentSentenceSplits(tokens, measurer).length > 0 ||
      findMajorClauseSplits(tokens, measurer).length > 0;
    let tmpPrev = 0;
    const minSegM = Math.min(
      ...safePlan.screenEnds.map((end) => {
        const m = measurer.measure(renderTokenSlice(tokens, tmpPrev, end, null, measurer.spec));
        tmpPrev = end;
        return m;
      }),
    );
    // In 72..84, allow AI's semantic 2-screen comma split as long as neither screen is a tiny fragment (<16)
    if ((fullM < measurer.earlySplitMin && !hasTwoSent) || minSegM < (hasTwoSent ? 10 : 16)) {
      const sameScreen = findBestAtInsideRange(tokens, 0, n, measurer);
      if (sameScreen.valid) {
        safePlan = { screenEnds: [n], atSplits: [sameScreen.atIdx] };
      }
    }
  }

  // Guard 2: Compact same-screen (85..91) ONLY in deterministic mode (!effectiveUsedAi).
  // NEVER collapse an AI-chosen 2-screen split when fullM > doubleLimit (84)!
  if (
    !effectiveUsedAi &&
    category === "needs_break" &&
    safePlan.screenEnds.length > 1 &&
    fullM > measurer.doubleLimit &&
    fullM <= measurer.compactSameScreenLimit &&
    findIndependentSentenceSplits(tokens, measurer).length === 0 &&
    findMajorClauseSplits(tokens, measurer).length === 0
  ) {
    let tmpPrev = 0;
    const minSegM = Math.min(
      ...safePlan.screenEnds.map((end) => {
        const m = measurer.measure(renderTokenSlice(tokens, tmpPrev, end, null, measurer.spec));
        tmpPrev = end;
        return m;
      }),
    );
    const split0 = safePlan.screenEnds[0] ?? 0;
    const split0HasComma =
      split0 > 0 && /[,，、\u2014\u2013]$/u.test(tokens[split0 - 1].text.replace(/["”»’')]+$/u, ""));
    const allowCompactMerge =
      measurer.spec.code === "es"
        ? fullM <= 89 && !(split0HasComma && minSegM >= 15)
        : !split0HasComma && minSegM < 24;
    if (allowCompactMerge) {
      const compactOne = findBestAtInsideRange(tokens, 0, n, measurer);
      if (compactOne.valid && compactOne.atIdx !== null) {
        const cand = renderTokenSlice(tokens, 0, n, compactOne.atIdx, measurer.spec);
        const candMetrics = measurer.analyzeScreen(cand);
        const bothFitSingle =
          (candMetrics.measuredBeforeAt ?? 999) <= measurer.singleLimit &&
          (candMetrics.measuredAfterAt ?? 999) <= measurer.singleLimit;
        if (!candMetrics.ratioOutOfBounds && bothFitSingle) {
          safePlan = {
            screenEnds: [n],
            atSplits: [compactOne.atIdx],
            compactSameScreen: true,
          };
        }
      }
    }
  }

  let prev = 0;
  const screens = safePlan.screenEnds.map((end, idx) => {
    const plainSeg = renderTokenSlice(tokens, prev, end, null, measurer.spec);
    const plainM = measurer.measure(plainSeg);
    const jpInternalPeriod =
      Boolean(measurer.spec.isJapanese) && plainSeg.slice(0, -1).includes("。") && plainM >= 12;

    // Never allow '@' on a screen already <= singleLimit
    let rawAt = plainM <= measurer.singleLimit && !jpInternalPeriod ? null : (safePlan.atSplits[idx] ?? null);
    // If multi-screen segment > singleLimit and AI omitted '@', auto-fill best '@' inside that screen without discarding AI's screen split!
    if (rawAt === null && plainM > measurer.singleLimit && safePlan.screenEnds.length > 1) {
      rawAt = findBestAtInsideRange(tokens, prev, end, measurer).atIdx;
    }
    const validAt = rawAt !== null && rawAt > prev && rawAt < end ? rawAt : null;
    const screenStr = renderTokenSlice(tokens, prev, end, validAt, measurer.spec);
    prev = end;
    return measurer.analyzeScreen(screenStr);
  });

  if (category === "citation_same_screen") {
    const sc0 = screens[0];
    let citeNote = "";
    const longTitleThreshold = Math.round(measurer.singleLimit * 1.42); // ~65 for 46-char spec
    const longTotalThreshold = Math.round(measurer.singleLimit * 2.25); // ~104 for 46-char spec
    if (sc0 && !sc0.hasAt && sc0.measuredTotal > measurer.singleLimit) {
      citeNote = `出处行超${measurer.singleLimit}未加@，请核对`;
    } else if (
      sc0?.hasAt &&
      (sc0.measuredTotal > longTotalThreshold ||
        (sc0.measuredAfterAt ?? 0) > longTitleThreshold ||
        (sc0.measuredBeforeAt ?? 0) > measurer.singleLimit + 28)
    ) {
      citeNote = `摘自标题较长（共${sc0.measuredTotal}，@前${sc0.measuredBeforeAt}/@后${sc0.measuredAfterAt}，原文一字未改），请确认是否需按语种规范加省略号缩略`;
    }
    return {
      sourceRowIndex,
      category,
      status: "citation_broken",
      usedAi: effectiveUsedAi,
      screens,
      reason: "出处行（摘自）：同屏双行不拆屏（原文一字不改）",
      reviewNote: citeNote,
    };
  }

  // Soft single-line exception (47..49): allowed when no mid-sentence full stop exists AND either AI intentionally kept it unbroken
  // (because breaking would cause ugly <16-char imbalance or rip a phrase) OR deterministic solver chose atIdx === null.
  const hasMidSentStopForSoft =
    !measurer.spec.isJapanese &&
    (findIndependentSentenceSplits(tokens, measurer).length > 0 || findMajorClauseSplits(tokens, measurer).length > 0);
  const bestOneCheck =
    screens.length === 1 && !screens[0].hasAt && fullM > measurer.singleLimit && fullM <= measurer.softNoBreakLimit
      ? findBestAtInsideRange(tokens, 0, n, measurer)
      : null;

  const isSoftSingle =
    screens.length === 1 &&
    !screens[0].hasAt &&
    fullM > measurer.singleLimit &&
    fullM <= measurer.softNoBreakLimit &&
    !hasMidSentStopForSoft &&
    (effectiveUsedAi || Boolean(bestOneCheck && bestOneCheck.atIdx === null));

  const phraseCushionCap =
    measurer.spec.mode === "char" ? measurer.softNoBreakLimit + 1 : measurer.softNoBreakLimit;

  const isCompactDouble =
    (Boolean(safePlan.compactSameScreen) || screens.length === 1) &&
    screens.length === 1 &&
    screens[0].hasAt &&
    fullM > measurer.doubleLimit &&
    fullM <= measurer.compactSameScreenLimit &&
    findIndependentSentenceSplits(tokens, measurer).length === 0 &&
    (screens[0].measuredBeforeAt ?? 0) <= (effectiveUsedAi ? phraseCushionCap : measurer.singleLimit) &&
    (screens[0].measuredAfterAt ?? 0) <= (effectiveUsedAi ? phraseCushionCap : measurer.singleLimit) &&
    (effectiveUsedAi || !screens[0].ratioOutOfBounds);

  let checkPrev = 0;
  const hasHardViolation = screens.some((sc, idx) => {
    const segStart = checkPrev;
    const segEnd = safePlan.screenEnds[idx];
    checkPrev = segEnd;

    if (isSoftSingle || isCompactDouble) return false;
    const screenMaxTotal =
      sc.hasAt &&
      (sc.measuredBeforeAt ?? 999) <= phraseCushionCap &&
      (sc.measuredAfterAt ?? 999) <= phraseCushionCap
        ? measurer.compactSameScreenLimit
        : measurer.doubleLimit;
    if (sc.measuredTotal > screenMaxTotal) return true;
    if (!effectiveUsedAi && sc.ratioOutOfBounds) return true;
    if (!sc.hasAt && sc.measuredTotal > measurer.singleLimit) return true;
    if (sc.exceedsSingleLimit) {
      const maxSide = Math.max(sc.measuredBeforeAt ?? 0, sc.measuredAfterAt ?? 0);
      if (maxSide <= phraseCushionCap) {
        if (effectiveUsedAi) {
          // AI explicitly chose a 47..50 cushion to preserve a proper noun or indivisible phrase -> keep it & annotate Col L!
          return false;
        }
        const strictAlt = findBestAtInsideRange(tokens, segStart, segEnd, measurer);
        if (!strictAlt.valid) return false;
      }
      return true;
    }
    return false;
  });

  if (hasHardViolation && effectiveUsedAi) {
    let p = 0;
    const repairedScreens = safePlan.screenEnds.map((end) => {
      const rep = findBestAtInsideRange(tokens, p, end, measurer);
      const s = renderTokenSlice(tokens, p, end, rep.atIdx, measurer.spec);
      p = end;
      return measurer.analyzeScreen(s);
    });
    const stillBad = repairedScreens.some(
      (sc) =>
        sc.measuredTotal >
          (sc.hasAt &&
          (sc.measuredBeforeAt ?? 999) <= measurer.singleLimit + 2 &&
          (sc.measuredAfterAt ?? 999) <= measurer.singleLimit + 2
            ? measurer.compactSameScreenLimit
            : measurer.doubleLimit) ||
        sc.ratioOutOfBounds ||
        (!sc.hasAt && sc.measuredTotal > measurer.singleLimit) ||
        Math.max(sc.measuredBeforeAt ?? 0, sc.measuredAfterAt ?? 0) > phraseCushionCap,
    );
    if (!stillBad) {
      return finalizeStatus(sourceRowIndex, category, repairedScreens, measurer, fullM, true, false, false);
    }
    const detPlan = solveOptimalBreakDeterministic(tokens, measurer);
    return evaluateAndFinalizePlan(sourceRowIndex, category, tokens, detPlan, measurer, false);
  }

  return finalizeStatus(sourceRowIndex, category, screens, measurer, fullM, effectiveUsedAi, isSoftSingle, isCompactDouble);
}

export function buildReviewNote(
  screens: ReturnType<SubtitleMeasurer["analyzeScreen"]>[],
  measurer: SubtitleMeasurer,
  fullM: number,
  isSoftSingle: boolean,
  isCompactDouble: boolean,
): string {
  const notes: string[] = [];

  if (isSoftSingle) {
    notes.push(`${measurer.singleLimit + 1}-${measurer.softNoBreakLimit}专名/无标点免加@（共${fullM}），请核对`);
  } else if (isCompactDouble) {
    const b = screens[0]?.measuredBeforeAt ?? 0;
    const a = screens[0]?.measuredAfterAt ?? 0;
    if (b > measurer.singleLimit || a > measurer.singleLimit) {
      notes.push(`超${measurer.doubleLimit}保留同屏且单行微超${measurer.singleLimit}（@前${b}/@后${a}），请核对`);
    }
  } else {
    for (let i = 0; i < screens.length; i += 1) {
      const sc = screens[i];
      const prefix = screens.length > 1 ? `第${i + 1}屏` : "";
      if (!sc.hasAt && sc.measuredTotal > measurer.singleLimit) {
        notes.push(`${prefix}超${measurer.singleLimit}未加@（${sc.measuredTotal}），请补断行`);
      } else if (sc.hasAt) {
        const b = sc.measuredBeforeAt ?? 0;
        const a = sc.measuredAfterAt ?? 0;
        if (b > measurer.singleLimit || a > measurer.singleLimit) {
          notes.push(`${prefix}单行微超${measurer.singleLimit}（@前${b}/@后${a}，保词组完整），请核对`);
        }
        if (sc.ratioOutOfBounds && (sc.ratio ?? 1) < 0.24 || (sc.ratio ?? 1) > 3.8) {
          notes.push(`${prefix}@前后长度差较大（${b}:${a}），请核对美观度`);
        }
        if (!measurer.spec.isJapanese && /[.?!।။។][”"»']?@/u.test(sc.text)) {
          notes.push(`${prefix}句号处同屏.@，请核对是否应分屏`);
        }
      }
      if (sc.measuredTotal > measurer.doubleLimit) {
        notes.push(`${prefix}总长超${measurer.doubleLimit}（${sc.measuredTotal}），请核对是否分屏`);
      }
    }
  }

  if (screens.length >= 3) {
    notes.push(`拆为${screens.length}屏，请核对是否分屏琐碎`);
  } else if (screens.length === 2) {
    const minM = Math.min(...screens.map((s) => s.measuredTotal));
    if (minM < measurer.minShortScreenWarn) {
      notes.push(`含较短分屏（${minM}），请核对是否琐碎`);
    }
  }

  return notes.join("；");
}

function finalizeStatus(
  sourceRowIndex: number,
  category: SubtitleRowCategory,
  screens: ReturnType<SubtitleMeasurer["analyzeScreen"]>[],
  measurer: SubtitleMeasurer,
  fullM: number,
  usedAi: boolean,
  isSoftSingle: boolean,
  isCompactDouble: boolean,
): ProcessedSubtitleRow {
  const reviewNote = buildReviewNote(screens, measurer, fullM, isSoftSingle, isCompactDouble);
  const anyWarn = screens.some(
    (s) => s.exceedsSingleLimit || (!usedAi && s.ratioOutOfBounds) || ((s.ratio ?? 1) < 0.24 || (s.ratio ?? 1) > 3.8),
  );
  let status: BreakOutcomeStatus = "broken_same_screen";
  let reason = usedAi ? "AI 意群断行" : "规则意群断行";

  if (isSoftSingle) {
    status = "soft_kept_single";
    reason = "47-49无标点专名保完整免断行";
  } else if (isCompactDouble) {
    status = "compact_kept_double";
    reason = "结构紧凑微超双行上限，保留同屏双行";
  } else if (anyWarn || reviewNote) {
    status = reviewNote && !anyWarn && screens.length > 1 ? "split_multi_screen" : "review_warning";
    reason = reviewNote || "存在超限或长短比悬殊，建议人工复查微调";
  } else if (screens.length > 1) {
    status = "split_multi_screen";
    reason = `${usedAi ? "AI " : ""}语义分 ${screens.length} 屏`;
  } else if (!screens[0]?.hasAt) {
    status = "untouched";
    reason = "未超单行上限";
  }

  return {
    sourceRowIndex,
    category,
    status,
    usedAi,
    screens,
    reason,
    reviewNote,
  };
}
