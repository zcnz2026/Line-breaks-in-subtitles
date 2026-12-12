/**
 * Spanish Morphological Analyzer & Syntactic Constituency Scorer (Scheme B)
 *
 * Provides:
 * 1. Full clitic-stripping (`-me/-te/-se/-nos/-os/-lo/-la/-los/-las/-le/-les`) and accent-restoring
 *    inflectional morphology for Spanish verbs (infinitives, gerunds, participles, and all finite
 *    person/tense/mood endings) so periphrastic verbal constructions never miss a conjugated form.
 * 2. Phrase-level constituency scoring (`VP_CORE`, `AP_CORE`, `NP_GENITIVE` vs `PP_ADJUNCT`,
 *    `al + Infinitive` temporal clauses, and root clause coordination).
 * 3. Cross-column context parsing (`In Time` / `Out Time` duration & `Chinese` / `English` clause counts).
 */

import type { SubtitleToken } from "./tokenizer";

export interface RowBreakContext {
  inTime?: string;
  outTime?: string;
  chineseRef?: string;
  englishRef?: string;
  role?: string;
  durationSec?: number;
  zhMidClauses?: number;
  enMidClauses?: number;
}

export function parseTimecodeSeconds(tc: string | undefined): number {
  if (!tc) return 0;
  const m = /^(\d+):(\d+):(\d+)[:.](\d+)$/u.exec(tc.trim());
  if (!m) return 0;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3]);
  const f = Number(m[4]);
  return h * 3600 + mi * 60 + s + f / 30;
}

export function buildRowBreakContext(raw: {
  inTime?: string;
  outTime?: string;
  chineseRef?: string;
  englishRef?: string;
  role?: string;
}): RowBreakContext {
  const tIn = parseTimecodeSeconds(raw.inTime);
  const tOut = parseTimecodeSeconds(raw.outTime);
  const durationSec = tOut > tIn ? Math.round((tOut - tIn) * 100) / 100 : 0;

  const zhClean = (raw.chineseRef ?? "")
    .trim()
    .replace(/[”"』」）)\s]+$/u, "")
    .replace(/[，。；！？、：…]+$/u, "");
  const zhMidClauses = (zhClean.match(/[，；：。！？]/gu) ?? []).length;

  const enClean = (raw.englishRef ?? "")
    .trim()
    .replace(/["”')\s]+$/u, "")
    .replace(/[.,;!?…—-]+$/u, "");
  const enMidClauses = (enClean.match(/[,;:—]/gu) ?? []).length;

  return {
    ...raw,
    durationSec,
    zhMidClauses,
    enMidClauses,
  };
}

const DEACCENT_MAP: Record<string, string> = {
  á: "a",
  é: "e",
  í: "i",
  ó: "o",
  ú: "u",
};

function stripAccents(s: string): string {
  return s.replace(/[áéíóú]/gu, (ch) => DEACCENT_MAP[ch] ?? ch);
}

const ENCLITIC_RE = /(?:me|te|se|nos|os|lo|la|los|las|le|les)$/u;

const NON_VERB_AR_ER_IR = new Set([
  "lugar", "hogar", "pesar", "altar", "mar", "par", "bazar", "azar", "pilar", "umbral",
  "mujer", "placer", "taller", "ayer", "líder", "carácter", "primer", "tercer", "cualquier",
  "chofer", "cadáver", "mártir", "porvenir", "elixir",
]);

export interface SpanishMorphInfo {
  clean: string;
  baseNoClitic: string;
  hasEnclitic: boolean;
  isInfinitive: boolean;
  isGerund: boolean;
  isParticiple: boolean;
  /** Canonical auxiliary/periphrastic lemma if recognized */
  periphrasticLemma:
    | "haber"
    | "ser"
    | "estar"
    | "seguir"
    | "continuar"
    | "quedar"
    | "empezar"
    | "comenzar"
    | "volver"
    | "llegar"
    | "acabar"
    | "dejar"
    | "terminar"
    | "tratar"
    | "ir"
    | "venir"
    | "llevar"
    | "ponerse"
    | "romper"
    | "echar"
    | "poder"
    | "querer"
    | "deber"
    | "soler"
    | "saber"
    | "necesitar"
    | "tener"
    | null;
}

export function analyzeSpanishWord(rawWord: string): SpanishMorphInfo {
  const clean = rawWord.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
  let stem = clean;
  let hasEnclitic = false;

  // Strip up to 2 enclitic pronouns (e.g. "decírselo" -> "decír" -> "decir", "resistiéndome" -> "resistiendo")
  for (let pass = 0; pass < 2; pass += 1) {
    if (stem.length >= 5 && ENCLITIC_RE.test(stem)) {
      const candidate = stem.replace(ENCLITIC_RE, "");
      const deacc = stripAccents(candidate);
      if (/(?:ar|er|ir|ando|iendo|yendo)$/u.test(deacc)) {
        stem = deacc;
        hasEnclitic = true;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  const isInfinitive =
    stem.length >= 3 &&
    (stem === "ir" || stem === "ver" || stem === "ser" || stem === "dar" || stem === "oír" || stem === "oir" ||
      (!NON_VERB_AR_ER_IR.has(stem) && /(?:ar|er|ir|ír)$/u.test(stem)));

  const isGerund = stem.length >= 5 && /(?:ando|iendo|yendo)$/u.test(stem);

  const isParticiple =
    (stem.length >= 4 && /(?:ado|ada|ados|adas|ido|ida|idos|idas|ído|ída|ídos|ídas)$/u.test(stem)) ||
    /^(?:hecho|hecha|hechos|hechas|dicho|dicha|dichos|dichas|visto|vista|vistos|vistas|puesto|puesta|puestos|puestas|escrito|escrita|escritos|escritas|abierto|abierta|abiertos|abiertas|cubierto|cubierta|muerto|muerta|muertos|muertas|vuelto|vuelta|resuelto|resuelta|roto|rota|rotos|rotas|impuesto|impuesta|expuesto|expuesta|dispuesto|dispuesta|dispuestos|dispuestas|satisfecho|satisfecha)$/u.test(
      stem,
    );

  let periphrasticLemma: SpanishMorphInfo["periphrasticLemma"] = null;
  if (/^(?:haber|he|has|ha|hay|hemos|habéis|han|había|habías|habíamos|habían|hube|hubo|hubieron|habré|habrá|habremos|habrán|habría|habríamos|habrían|haya|hayas|hayamos|hayan|hubiera|hubieras|hubiéramos|hubieran|hubiese|hubiesen|habiendo)$/u.test(stem)) {
    periphrasticLemma = "haber";
  } else if (/^(?:ser|soy|eres|es|somos|sois|son|era|eras|éramos|eran|fui|fuiste|fue|fuimos|fueron|seré|será|seremos|serán|sería|serían|sea|seas|seamos|sean|fuera|fueran|fuese|fuesen|sido|siendo)$/u.test(stem)) {
    periphrasticLemma = "ser";
  } else if (/^(?:estar|estoy|estás|está|estamos|estáis|están|estaba|estabas|estábamos|estaban|estuve|estuvo|estuvimos|estuvieron|estaré|estará|estarán|estaría|estarían|esté|estés|estemos|estén|estuviera|estuvieran|estando|estado)$/u.test(stem)) {
    periphrasticLemma = "estar";
  } else if (/^(?:seguir|sigo|sigues|sigue|seguimos|siguen|seguía|seguías|seguíamos|seguían|seguí|seguiste|siguió|seguimos|siguieron|seguiré|seguirá|seguirán|seguiría|siga|sigan|siguiera|siguieran|siguiendo|seguido)$/u.test(stem)) {
    periphrasticLemma = "seguir";
  } else if (/^(?:continuar|continúo|continúa|continúan|continuaba|continuaban|continué|continuó|continuaron|continuará|continúe|continúen)$/u.test(stem)) {
    periphrasticLemma = "continuar";
  } else if (/^(?:quedar|quedo|quedas|queda|quedamos|quedan|quedaba|quedaban|quedé|quedó|quedaron|quedaré|quedará|quedaría|quede|queden|quedara|quedaran|quedado)$/u.test(stem)) {
    periphrasticLemma = "quedar";
  } else if (/^(?:empezar|empiezo|empiezas|empieza|empezamos|empiezan|empezaba|empezaban|empecé|empezaste|empezó|empezaron|empezará|empiece|empiecen|empezara|empezaran|empezado)$/u.test(stem)) {
    periphrasticLemma = "empezar";
  } else if (/^(?:comenzar|comienzo|comienza|comienzan|comenzaba|comenzaban|comencé|comenzó|comenzaron|comenzará|comience|comiencen|comenzado)$/u.test(stem)) {
    periphrasticLemma = "comenzar";
  } else if (/^(?:volver|vuelvo|vuelves|vuelve|volvemos|vuelven|volvía|volvían|volví|volvió|volvimos|volvieron|volveré|volverá|volverán|volvería|vuelva|vuelvan|volviera|volvieran|vuelto)$/u.test(stem)) {
    periphrasticLemma = "volver";
  } else if (/^(?:llegar|llego|llegas|llega|llegamos|llegan|llegaba|llegaban|llegué|llegó|llegaron|llegaré|llegará|llegaría|llegue|lleguen|llegara|llegaran|llegado)$/u.test(stem)) {
    periphrasticLemma = "llegar";
  } else if (/^(?:acabar|acabo|acabas|acaba|acabamos|acaban|acababa|acabábamos|acababan|acabé|acabó|acabaron|acabará|acabe|acaben|acabado)$/u.test(stem)) {
    periphrasticLemma = "acabar";
  } else if (/^(?:dejar|dejo|dejas|deja|dejamos|dejan|dejaba|dejábamos|dejaban|dejé|dejó|dejaron|dejaré|dejará|dejaría|deje|dejen|dejara|dejaran|dejado)$/u.test(stem)) {
    periphrasticLemma = "dejar";
  } else if (/^(?:terminar|termino|termina|terminan|terminaba|terminaban|terminé|terminó|terminaron)$/u.test(stem)) {
    periphrasticLemma = "terminar";
  } else if (/^(?:tratar|trato|trata|tratan|trataba|trataban|traté|trató|trataron|trate|traten|tratado)$/u.test(stem)) {
    periphrasticLemma = "tratar";
  } else if (/^(?:ir|voy|vas|va|vamos|vais|van|iba|ibas|íbamos|iban|yendo|ido)$/u.test(stem)) {
    periphrasticLemma = "ir";
  } else if (/^(?:venir|vengo|viene|vienen|venía|venían|vine|vino|vinieron)$/u.test(stem)) {
    periphrasticLemma = "venir";
  } else if (/^(?:llevar|llevo|llevas|lleva|llevamos|llevan|llevaba|llevaban|llevé|llevó|llevaron|lleves|lleve|lleven)$/u.test(stem)) {
    periphrasticLemma = "llevar";
  } else if (/^(?:ponerse|pongo|pone|ponen|ponía|ponían|puse|puso|pusieron)$/u.test(stem)) {
    periphrasticLemma = "ponerse";
  } else if (/^(?:romper|rompo|rompe|rompen|rompí|rompió|rompieron)$/u.test(stem)) {
    periphrasticLemma = "romper";
  } else if (/^(?:echar|echo|echa|echan|eché|echó|echaron)$/u.test(stem)) {
    periphrasticLemma = "echar";
  } else if (/^(?:poder|puedo|puedes|puede|podemos|podéis|pueden|podía|podías|podíamos|podían|pude|pudiste|pudo|pudimos|pudieron|podré|podrá|podremos|podrán|podría|podrías|podríamos|podrían|pueda|puedas|podamos|puedan|pudiera|pudieras|pudiéramos|pudieran|pudiese|pudiesen|pudiendo|podido)$/u.test(stem)) {
    periphrasticLemma = "poder";
  } else if (/^(?:querer|quiero|quieres|quiere|queremos|quieren|quería|querías|queríamos|querían|quise|quiso|quisimos|quisieron|querría|querrían|quiera|quieran|quisiera|quisieran|queriendo|querido)$/u.test(stem)) {
    periphrasticLemma = "querer";
  } else if (/^(?:deber|debo|debes|debe|debemos|deben|debía|debías|debíamos|debían|debí|debió|debieron|debería|deberías|deberíamos|deberían|deba|deban|debido)$/u.test(stem)) {
    periphrasticLemma = "deber";
  } else if (/^(?:soler|suelo|sueles|suele|solemos|suelen|solía|solías|solíamos|solían)$/u.test(stem)) {
    periphrasticLemma = "soler";
  } else if (/^(?:necesitar|necesito|necesitas|necesita|necesitamos|necesitan|necesitaba|necesitaban|necesité|necesitó|necesitaron)$/u.test(stem)) {
    periphrasticLemma = "necesitar";
  } else if (/^(?:tener|tengo|tienes|tiene|tenemos|tenéis|tienen|tenía|tenías|teníamos|tenían|tuve|tuviste|tuvo|tuvimos|tuvieron|tendré|tendrá|tendrán|tendría|tendrían|tenga|tengas|tengamos|tengan|tuviera|tuvieras|tuviéramos|tuvieran|teniendo|tenido)$/u.test(stem)) {
    periphrasticLemma = "tener";
  }

  return {
    clean,
    baseNoClitic: stem,
    hasEnclitic,
    isInfinitive,
    isGerund,
    isParticiple,
    periphrasticLemma,
  };
}

const DEGREE_ADVERBS = new Set([
  "muy", "tan", "más", "menos", "bastante", "demasiado", "sumamente", "totalmente",
  "perfectamente", "realmente", "verdaderamente", "completamente", "íntimamente",
  "absolutamente", "extremadamente", "profundamente", "claramente", "gravemente",
  "plenamente", "altamente", "seriamente", "estrictamente", "relativamente", "puramente",
]);

/**
 * Phrase-level Spanish constituency adjustment on top of lexical scoring.
 */
export function scoreSpanishConstituencyBreak(
  tokens: SubtitleToken[],
  splitIdx: number,
  hasPunctEnd: boolean,
): number {
  if (hasPunctEnd || splitIdx <= 0 || splitIdx >= tokens.length) return 0;

  const leftMorph = analyzeSpanishWord(tokens[splitIdx - 1].text);
  const rightMorph = analyzeSpanishWord(tokens[splitIdx].text);
  const prevMorph = splitIdx >= 2 ? analyzeSpanishWord(tokens[splitIdx - 2].text) : null;
  const nextMorph = splitIdx + 1 < tokens.length ? analyzeSpanishWord(tokens[splitIdx + 1].text) : null;

  const next2Morph = splitIdx + 2 < tokens.length ? analyzeSpanishWord(tokens[splitIdx + 2].text) : null;
  const next3Morph = splitIdx + 3 < tokens.length ? analyzeSpanishWord(tokens[splitIdx + 3].text) : null;

  let delta = 0;

  // 0. Reduplicative manner/temporal idioms ("paso a paso", "poco a poco", "día a día", "uno a uno", "año tras año", "taza tras taza")
  if (
    ((rightMorph.clean === "a" || rightMorph.clean === "tras") &&
      leftMorph.clean.length >= 3 &&
      leftMorph.clean === nextMorph?.clean) ||
    ((leftMorph.clean === "a" || leftMorph.clean === "tras") &&
      prevMorph !== null &&
      prevMorph.clean.length >= 3 &&
      prevMorph.clean === rightMorph.clean)
  ) {
    delta -= 78;
  }
  // Attach tight post-verbal reduplicative manner adverbial ("ir ascendiendo paso a paso @ a base de...") to its verb when an outer adjunct follows
  if (
    (rightMorph.clean === "paso" || rightMorph.clean === "poco") &&
    nextMorph?.clean === "a" &&
    next2Morph?.clean === rightMorph.clean &&
    (leftMorph.isGerund || leftMorph.isInfinitive || leftMorph.isParticiple || leftMorph.periphrasticLemma !== null) &&
    splitIdx + 3 < tokens.length
  ) {
    delta -= 26;
  }

  // 0b. Compound prepositions (2-word & 3-word): never split inside, and boost breaking cleanly BEFORE them
  if (
    (/^(?:gracias|pese|debido|respecto|conforme|frente|junto)$/u.test(leftMorph.clean) &&
      (rightMorph.clean === "a" || rightMorph.clean === "al")) ||
    (prevMorph?.clean === "en" && leftMorph.clean === "torno" && (rightMorph.clean === "a" || rightMorph.clean === "al")) ||
    (leftMorph.clean === "de" && rightMorph.clean === "acuerdo" && nextMorph?.clean === "con") ||
    (prevMorph?.clean === "de" && leftMorph.clean === "acuerdo" && rightMorph.clean === "con") ||
    (leftMorph.clean === "con" && rightMorph.clean === "tal" && nextMorph?.clean === "de") ||
    (prevMorph?.clean === "con" && leftMorph.clean === "tal" && rightMorph.clean === "de") ||
    (leftMorph.clean === "en" && /^(?:consonancia|relación|comparación)$/u.test(rightMorph.clean) && nextMorph?.clean === "con") ||
    (prevMorph?.clean === "en" && /^(?:consonancia|relación|comparación)$/u.test(leftMorph.clean) && rightMorph.clean === "con") ||
    ((prevMorph?.clean === "a" || prevMorph?.clean === "en" || prevMorph?.clean === "por" || prevMorph?.clean === "al") &&
      /^(?:base|través|pesar|causa|fin|aras|vez|lugar|medio|diferencia|culpa|cambio|busca|nombre|lado|punto)$/u.test(leftMorph.clean) &&
      (rightMorph.clean === "de" || rightMorph.clean === "del")) ||
    (/^(?:cerca|lejos|antes|después|alrededor|encima|debajo|dentro|fuera|acerca|además)$/u.test(leftMorph.clean) &&
      (rightMorph.clean === "de" || rightMorph.clean === "del" || rightMorph.clean === "que"))
  ) {
    delta -= 74;
  }
  if (
    (/^(?:gracias|pese|debido)$/u.test(rightMorph.clean) && (nextMorph?.clean === "a" || nextMorph?.clean === "al")) ||
    (rightMorph.clean === "de" && nextMorph?.clean === "acuerdo" && next2Morph?.clean === "con") ||
    (rightMorph.clean === "con" && nextMorph?.clean === "tal" && next2Morph?.clean === "de") ||
    (rightMorph.clean === "en" && /^(?:consonancia|relación|comparación)$/u.test(nextMorph?.clean ?? "") && next2Morph?.clean === "con") ||
    (rightMorph.clean === "a" &&
      /^(?:base|través|pesar|causa|fin|diferencia|cambio)$/u.test(nextMorph?.clean ?? "") &&
      (next2Morph?.clean === "de" || next2Morph?.clean === "del")) ||
    (rightMorph.clean === "en" &&
      /^(?:vez|lugar|aras|busca|nombre)$/u.test(nextMorph?.clean ?? "") &&
      (next2Morph?.clean === "de" || next2Morph?.clean === "del")) ||
    (rightMorph.clean === "por" && /^(?:medio|culpa)$/u.test(nextMorph?.clean ?? "") && (next2Morph?.clean === "de" || next2Morph?.clean === "del")) ||
    (rightMorph.clean === "con" && nextMorph?.clean === "respecto" && (next2Morph?.clean === "a" || next2Morph?.clean === "al"))
  ) {
    delta += 26;
  }

  // 0c. Keep [Verb + 2-word Short Direct Object] ("practicar la verdad @ de acuerdo con...", "abrir mi corazón @ con...") together when an outer PP/clause immediately follows
  if (
    (leftMorph.isInfinitive || leftMorph.isGerund || leftMorph.isParticiple || leftMorph.periphrasticLemma !== null) &&
    /^(?:el|la|los|las|un|una|mi|tu|su|mis|tus|sus|este|esta|ese|esa)$/u.test(rightMorph.clean) &&
    nextMorph !== null &&
    nextMorph.clean.length >= 3 &&
    next2Morph !== null &&
    /^(?:de|con|en|para|por|sin|gracias|pese|debido|según|bajo|sobre|ante|entre|hacia|hasta|desde|y|e|o|pero|aunque|porque|cuando|mientras)$/u.test(
      next2Morph.clean,
    ) &&
    !(next2Morph.clean === "de" && next3Morph !== null && !/^(?:acuerdo|manera|forma|modo)$/u.test(next3Morph.clean))
  ) {
    delta -= 20;
  }

  // 0c-2. Conversely, when a Verb is followed by a LONG Coordinate Object [Det ... y/ni/o + Det ...] ("ganaba @ la alta estima y los elogios", "cuidar @ a mi esposa ni a mi familia"),
  // boost breaking BEFORE the entire coordinate object so we don't split inside [NP1 @ y NP2]!
  if (
    /^(?:el|la|los|las|un|una|unos|unas|mi|tu|su|mis|tus|sus)$/u.test(rightMorph.clean) &&
    (leftMorph.isInfinitive ||
      leftMorph.isGerund ||
      leftMorph.periphrasticLemma !== null ||
      /(?:aba|aban|ía|ían|ó|ió|aron|ieron|é|í|amos|emos|imos)$/u.test(leftMorph.clean))
  ) {
    for (let c = splitIdx + 2; c <= Math.min(tokens.length - 2, splitIdx + 4); c += 1) {
      const cw = analyzeSpanishWord(tokens[c].text).clean;
      const cn = analyzeSpanishWord(tokens[c + 1].text).clean;
      if (/^(?:y|e|o|u|ni)$/u.test(cw) && /^(?:el|la|los|las|un|una|unos|unas|mi|tu|su|mis|tus|sus)$/u.test(cn)) {
        delta += 22;
        break;
      }
    }
  }

  // 0d. Short Subject + Restrictive Relative Clause ("El poco dinero que me quedaba @ casi se había acabado"):
  // Do not orphan a <=4-token initial subject head before "que", and boost breaking right after the short relative verb before the main predicate
  if (
    splitIdx >= 2 &&
    splitIdx <= 4 &&
    rightMorph.clean === "que" &&
    leftMorph.periphrasticLemma === null &&
    !leftMorph.isInfinitive &&
    !leftMorph.isGerund &&
    splitIdx + 3 < tokens.length
  ) {
    let relVerbPos = -1;
    for (let p = splitIdx + 1; p <= Math.min(tokens.length - 2, splitIdx + 3); p += 1) {
      const m = analyzeSpanishWord(tokens[p].text);
      if (m.periphrasticLemma !== null || /(?:aba|aban|ía|ían|ó|ió|aron|ieron|é|í|amos|emos|imos)$/u.test(m.clean)) {
        relVerbPos = p;
        break;
      }
    }
    if (relVerbPos > 0 && relVerbPos + 1 < tokens.length) {
      for (let q = relVerbPos + 1; q <= Math.min(tokens.length - 1, relVerbPos + 4); q += 1) {
        const mq = analyzeSpanishWord(tokens[q].text);
        if (mq.periphrasticLemma !== null || /(?:aba|aban|ía|ían|ó|ió|aron|ieron)$/u.test(mq.clean)) {
          delta -= 26;
          break;
        }
      }
    }
  }
  if (
    splitIdx >= 4 &&
    splitIdx <= 7 &&
    (leftMorph.periphrasticLemma !== null || /(?:aba|aban|ía|ían|ó|ió|aron|ieron|é|í|amos|emos|imos)$/u.test(leftMorph.clean))
  ) {
    let hasQueBefore = false;
    for (let b = Math.max(2, splitIdx - 3); b < splitIdx; b += 1) {
      if (analyzeSpanishWord(tokens[b].text).clean === "que") {
        hasQueBefore = true;
        break;
      }
    }
    if (hasQueBefore) {
      for (let q = splitIdx; q <= Math.min(tokens.length - 1, splitIdx + 3); q += 1) {
        const mq = analyzeSpanishWord(tokens[q].text);
        if (mq.periphrasticLemma !== null || /(?:aba|aban|ía|ían|ó|ió|aron|ieron)$/u.test(mq.clean)) {
          delta += 24;
          break;
        }
      }
    }
  }

  // 1. Complete morphological Verbal Periphrases (VP_CORE) across all conjugations & enclitics:
  // 1a. Aspectual [seguir / continuar / estar / ir / venir / llevar + Gerund(+clitic)] ("seguir resistiéndome", "lleves creyendo")
  if (
    (leftMorph.periphrasticLemma === "seguir" ||
      leftMorph.periphrasticLemma === "continuar" ||
      leftMorph.periphrasticLemma === "estar" ||
      leftMorph.periphrasticLemma === "ir" ||
      leftMorph.periphrasticLemma === "venir" ||
      leftMorph.periphrasticLemma === "llevar") &&
    rightMorph.isGerund
  ) {
    delta -= 78;
  }

  // 1b. Inchoative [empezar / comenzar / volver / llegar / ir / ponerse / romper / echar + a + Inf(+clitic)] ("empecé a disfrutar")
  if (
    rightMorph.clean === "a" &&
    nextMorph?.isInfinitive &&
    (leftMorph.periphrasticLemma === "empezar" ||
      leftMorph.periphrasticLemma === "comenzar" ||
      leftMorph.periphrasticLemma === "volver" ||
      leftMorph.periphrasticLemma === "llegar" ||
      leftMorph.periphrasticLemma === "ir" ||
      leftMorph.periphrasticLemma === "ponerse" ||
      leftMorph.periphrasticLemma === "romper" ||
      leftMorph.periphrasticLemma === "echar")
  ) {
    delta -= 75;
  }

  // 1c. Terminative/Conative [dejar / acabar / terminar / tratar + de + Inf(+clitic)] ("dejaron de asistir")
  if (
    rightMorph.clean === "de" &&
    nextMorph?.isInfinitive &&
    (leftMorph.periphrasticLemma === "dejar" ||
      leftMorph.periphrasticLemma === "acabar" ||
      leftMorph.periphrasticLemma === "terminar" ||
      leftMorph.periphrasticLemma === "tratar")
  ) {
    delta -= 80;
  }

  // 1d. Modal + Infinitive(+clitic) ("podría haberme", "quería superar")
  if (
    (leftMorph.periphrasticLemma === "poder" ||
      leftMorph.periphrasticLemma === "querer" ||
      leftMorph.periphrasticLemma === "deber" ||
      leftMorph.periphrasticLemma === "soler" ||
      leftMorph.periphrasticLemma === "necesitar") &&
    rightMorph.isInfinitive
  ) {
    delta -= 45;
  }

  // 1e. Light-verb & body-part idioms ("hacer estragos", "hacer frente", "poner en juego", "dejar de lado", "tener en cuenta", "con los pies en la tierra")
  if (
    (/^(?:hacer|hace|hacen|hacía|hacían|hizo|hicieron|hecho)$/u.test(leftMorph.clean) &&
      /^(?:estragos|frente|hincapié|caso|falta|daño|mella)$/u.test(rightMorph.clean)) ||
    (/^(?:poner|pone|ponen|puso|pusieron|puesto)$/u.test(leftMorph.clean) &&
      rightMorph.clean === "en" &&
      /^(?:juego|práctica|marcha|duda|evidencia|peligro)$/u.test(nextMorph?.clean ?? "")) ||
    (leftMorph.periphrasticLemma === "tener" && rightMorph.clean === "en" && nextMorph?.clean === "cuenta") ||
    (leftMorph.periphrasticLemma === "dejar" && rightMorph.clean === "de" && nextMorph?.clean === "lado") ||
    (leftMorph.clean === "pies" && rightMorph.clean === "en" && nextMorph?.clean === "la")
  ) {
    delta -= 75;
  }

  // 2. Adjective Phrase (AP_CORE) & Idiomatic Adverbials ("cada vez más", "perfectamente capaz", "íntimamente relacionados")
  if (
    (prevMorph?.clean === "cada" && leftMorph.clean === "vez" && /^(?:más|menos|mayor|menor|mejor|peor)$/u.test(rightMorph.clean)) ||
    (leftMorph.clean === "cada" && rightMorph.clean === "vez") ||
    (prevMorph?.clean === "en" && leftMorph.clean === "primer" && rightMorph.clean === "lugar") ||
    (leftMorph.clean === "sobre" && rightMorph.clean === "todo") ||
    (leftMorph.clean === "por" && /^(?:completo|supuesto|ejemplo|eso|esto|lo)$/u.test(rightMorph.clean)) ||
    (leftMorph.clean === "sin" && rightMorph.clean === "embargo") ||
    (leftMorph.clean === "en" && /^(?:absoluto|cambio|realidad|efecto|general|consecuencia)$/u.test(rightMorph.clean))
  ) {
    delta -= 68;
  }
  if (
    DEGREE_ADVERBS.has(leftMorph.clean) &&
    (rightMorph.isParticiple ||
      (!rightMorph.isInfinitive &&
        !rightMorph.isGerund &&
        rightMorph.clean.length >= 4 &&
        !/^(?:que|como|cuando|donde|porque|aunque|para|por|con|sin|en|de|a)$/u.test(rightMorph.clean)))
  ) {
    delta -= 58;
  }
  // Protect [Adjective + a + tonic pronoun] ("externas a ellos @ de las que", "inherente a él")
  if (
    rightMorph.clean === "a" &&
    /^(?:él|ella|ellos|ellas|mí|ti|sí|nosotros|ustedes|todos)$/u.test(nextMorph?.clean ?? "") &&
    !leftMorph.isInfinitive &&
    !leftMorph.isGerund &&
    leftMorph.periphrasticLemma === null
  ) {
    delta -= 42;
  }

  // 3. Temporal infinitival clause starter: "al + Infinitive" ("@ al leer las palabras...", "@ al escuchar...")
  if (rightMorph.clean === "al" && nextMorph?.isInfinitive) {
    delta += 28;
  }

  // 4. NP Genitive vs Later Adjunct PP:
  // If rightWord is "de"/"del" attaching a short noun modifier ("intereses de la casa", "suelo de cemento")
  // and within the next 2..5 tokens there is an Adjunct PP ("en...", "durante...", "con...", "para...", "por...") or coordinate "y",
  // dampen breaking at the internal "de" so the outer Adjunct PP wins!
  if (
    (rightMorph.clean === "de" || rightMorph.clean === "del") &&
    leftMorph.clean.length >= 4 &&
    !leftMorph.isInfinitive &&
    !leftMorph.isGerund &&
    leftMorph.periphrasticLemma === null &&
    !/^(?:antes|después|luego|cerca|lejos|encima|debajo|dentro|fuera|acerca|pesar|fin|vez|aras|cargo|base)$/u.test(
      leftMorph.clean,
    )
  ) {
    for (let look = splitIdx + 2; look < Math.min(tokens.length - 1, splitIdx + 6); look += 1) {
      const lw = tokens[look].text.trim().toLowerCase();
      if (/^(?:durante|mediante|para|por|con|sin|bajo|sobre|entre|hacia|hasta|desde|según|en)$/u.test(lw)) {
        delta -= 18;
        break;
      }
    }
  }

  // Encourage breaking BEFORE clear temporal/locative/instrumental Adjunct PPs after a completed NP/pronoun
  if (
    /^(?:durante|mediante)$/u.test(rightMorph.clean) ||
    (rightMorph.clean === "en" && /^(?:primer|segundo|último|aquel|aquella|esa|ese|esta|este)$/u.test(nextMorph?.clean ?? "")) ||
    (rightMorph.clean === "con" && /^(?:cada|todos|todas|toda|todo)$/u.test(nextMorph?.clean ?? "")) ||
    (rightMorph.clean === "de" && /^(?:esa|esta|aquella)$/u.test(nextMorph?.clean ?? "") && splitIdx + 2 < tokens.length && /^(?:manera|forma|modo)$/u.test(tokens[splitIdx + 2].text.trim().replace(/[^\p{L}]/gu, "").toLowerCase())) ||
    (/^(?:dentro|fuera|alrededor|encima|debajo|delante|detrás|cerca|lejos)$/u.test(rightMorph.clean) &&
      (nextMorph?.clean === "de" || nextMorph?.clean === "del") &&
      leftMorph.clean !== "existe" &&
      leftMorph.periphrasticLemma !== "estar" &&
      leftMorph.periphrasticLemma !== "ser" &&
      leftMorph.periphrasticLemma !== "quedar")
  ) {
    delta += 22;
  }

  // Keep "dentro de todos" / "delante de todos" intact when followed by coordinate predicate "y..."
  if (
    /^(?:dentro|fuera|encima|debajo|delante|detrás|cerca|lejos)$/u.test(rightMorph.clean) &&
    nextMorph?.clean === "de" &&
    prevMorph !== null &&
    leftMorph.clean === "existe"
  ) {
    delta -= 24;
  }

  return delta;
}

/**
 * Checks whether a token slice `[start, end)` contains any finite verb, infinitive, or gerund.
 * Used by multi-screen DP to detect predicate-less trailing fragments ("justo al lado del baño.").
 */
export function hasSpanishVerbalNucleus(
  tokens: SubtitleToken[],
  start: number,
  end: number,
  isFiniteVerbFn: (w: string, prev: string) => boolean,
): boolean {
  for (let i = start; i < end; i += 1) {
    const m = analyzeSpanishWord(tokens[i].text);
    const prev = i > start ? analyzeSpanishWord(tokens[i - 1].text).clean : "";
    if (m.isInfinitive || m.isGerund || m.periphrasticLemma !== null || isFiniteVerbFn(m.clean, prev)) {
      return true;
    }
  }
  return false;
}
