/**
 * Language-Family & Per-Language Isolated Grammar Profiles
 *
 * Architectural guarantee:
 * Every language (`spec.code`) resolves to its OWN isolated lexical sets (`nonFinalWords`,
 * `nonInitialWords`, `clauseStarters`, `bareConjBeforeComma`, `elidedProcliticRe`).
 * Words from one language or family NEVER bleed into another (e.g., Italian/Indonesian "di"
 * never penalizes Spanish "di" [past tense of dar]; Italian "se" ["if"] never boosts Spanish
 * reflexive clitic "se"; German "die" never penalizes English verb "die"; Italian "i" never
 * penalizes English pronoun "I").
 */

export type LanguageFamilyId =
  | "romance"        // 罗曼语族: es, it, fr, pt, ro, ht
  | "germanic"       // 日耳曼语族: en, de, nl
  | "slavic_baltic"  // 斯拉夫与波罗的语族: ru, uk, bg, sr, hr, pl, sk, lt
  | "hellenic"       // 希腊语族: el
  | "austronesian"   // 南岛语系: id, tl
  | "uralic"         // 乌拉尔语系: hu
  | "afroasiatic"    // 闪含语系 (RTL): ar, he
  | "indo_aryan"     // 印欧-印度雅利安语支: hi, ne
  | "austroasiatic"  // 南亚语系: vi, km
  | "hmong_mien"     // 苗瑶语系: hmn, hmn-report
  | "kra_dai"        // 侗台/壮侗语系: th, lo
  | "sino_tibetan"   // 汉藏语系藏缅语族: my
  | "japonic"        // 日本语系: ja
  | "koreanic"       // 朝鲜语系: ko
  | "mongolic"       // 蒙古语系: mn
  | "armenian"       // 印欧-亚美尼亚语支: hy
  | "kartvelian"     // 南高加索/卡特维尔语系: ka
  | "bantu";         // 班图语支: sw

export interface LanguageGrammarProfile {
  readonly code: string;
  readonly family: LanguageFamilyId;
  /** Proclitics, articles, prepositions, auxiliaries, possessives of THIS language ONLY that must NOT end a line/screen */
  readonly nonFinalWords: ReadonlySet<string>;
  /** Postpositions or enclitic particles of THIS language ONLY that must NOT start a new line/screen */
  readonly nonInitialWords: ReadonlySet<string>;
  /** Clause-introducing conjunctions, relatives, or prepositions of THIS language ONLY */
  readonly clauseStarters: ReadonlySet<string>;
  /** Conjunctions of THIS language ONLY that must not be stranded before a parenthetical comma (e.g. "y," / "pero,") */
  readonly bareConjBeforeComma: ReadonlySet<string>;
  /** Language-specific apostrophe proclitic pattern (ONLY enabled where orthographic elision exists) */
  readonly elidedProcliticRe?: RegExp;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

function setOf(words: readonly string[]): ReadonlySet<string> {
  return new Set(words);
}

// ============================================================================
// 1. ROMANCE FAMILY (罗曼语族 — 各语种严格独立词表，绝不互串)
// ============================================================================

const ES_PROFILE: LanguageGrammarProfile = {
  code: "es",
  family: "romance",
  // Pure Spanish ONLY (no Italian "di"/"da"/"in"/"su"/"i", no French "ce"/"cet"/"des")
  nonFinalWords: setOf([
    // Articles & contractions
    "el", "la", "los", "las", "un", "una", "unos", "unas", "al", "del",
    // Prepositions (19 standard Spanish prepositions)
    "a", "ante", "bajo", "con", "contra", "de", "desde", "durante", "en", "entre",
    "hacia", "hasta", "mediante", "para", "por", "según", "sin", "sobre", "tras",
    // Unstressed clitic pronouns
    "me", "te", "se", "nos", "os", "le", "les", "lo",
    // Possessives, demonstratives & determiners
    "mi", "tu", "su", "mis", "tus", "sus",
    "nuestro", "nuestra", "nuestros", "nuestras",
    "vuestro", "vuestra", "vuestros", "vuestras",
    "cuyo", "cuya", "cuyos", "cuyas",
    "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas",
    "aquel", "aquella", "aquellos", "aquellas",
    "cada", "recién",
    // Negation, degree adverbs & bare conjunctions
    "no", "ni", "muy", "más", "tan", "y", "e", "o", "u", "pero", "sino", "que",
    // Auxiliary haber & monosyllabic/weak copulas
    "he", "has", "ha", "hemos", "habéis", "han",
    "había", "habían", "hubiera", "hubieran", "haya", "hayan", "habría", "habrían",
    "es", "son", "fue", "fueron", "era", "eran", "está", "están", "estaba", "estaban",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "que", "porque", "cuando", "donde", "dónde", "mientras", "como", "cómo", "si", "aunque",
    "pero", "sino", "y", "e", "o", "u", "ni", "para", "sin", "durante",
    "además", "entonces", "luego", "después", "antes", "incluso", "hasta", "desde",
    "sobre", "entre", "mediante", "hacia", "con", "contra", "tras", "según",
  ]),
  bareConjBeforeComma: setOf([
    "y", "e", "o", "u", "pero", "sino", "ni", "cuando", "aunque", "mientras", "si", "como", "porque",
  ]),
};

const IT_PROFILE: LanguageGrammarProfile = {
  code: "it",
  family: "romance",
  nonFinalWords: setOf([
    "il", "lo", "la", "i", "gli", "le", "un", "uno", "una",
    "di", "a", "ad", "da", "in", "con", "su", "per", "tra", "fra",
    "lungo", "verso", "contro", "senza", "durante", "mediante", "attraverso", "oltre", "entro", "secondo", "presso",
    "del", "dello", "della", "dei", "degli", "delle",
    "al", "allo", "alla", "ai", "agli", "alle",
    "dal", "dallo", "dalla", "dai", "dagli", "dalle",
    "nel", "nello", "nella", "nei", "negli", "nelle",
    "sul", "sullo", "sulla", "sui", "sugli", "sulle",
    "mi", "ti", "si", "ci", "vi", "ne",
    "non", "né", "e", "ed", "o", "ma", "se", "che", "più", "molto", "così", "come",
    "è", "ha", "ho", "hai", "hanno", "sono", "era", "ero", "erano", "sia", "fosse", "fossero",
    "mio", "mia", "miei", "mie", "tuo", "tua", "tuoi", "tue",
    "suo", "sua", "suoi", "sue", "nostro", "nostra", "nostri", "nostre",
    "vostro", "vostra", "vostri", "vostre", "loro",
    "questo", "questa", "questi", "queste", "quello", "quella", "quei", "quegli", "quelle",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "che", "perché", "quando", "dove", "mentre", "come", "se", "anche", "ma", "però",
    "oppure", "quindi", "così", "e", "ed", "né", "o", "per", "con", "in", "su", "da",
    "senza", "dopo", "prima", "durante", "mediante", "attraverso",
  ]),
  bareConjBeforeComma: setOf(["e", "ed", "o", "ma", "però", "né", "se", "quando", "mentre", "perché"]),
  elidedProcliticRe: /^(?:l'|d'|un'|dell'|all'|dall'|nell'|sull'|c'|quell'|quest'|n'|m'|t'|s'|v')$/iu,
};

const FR_PROFILE: LanguageGrammarProfile = {
  code: "fr",
  family: "romance",
  nonFinalWords: setOf([
    "le", "la", "les", "un", "une", "des", "du", "de", "au", "aux",
    "à", "dans", "en", "sur", "sous", "par", "pour", "sans", "avec", "chez", "vers", "entre", "contre", "dès", "depuis", "pendant",
    "je", "tu", "il", "elle", "on", "nous", "vous", "ils", "elles",
    "me", "te", "se", "lui", "leur", "y",
    "ce", "cet", "cette", "ces",
    "mon", "ton", "son", "ma", "ta", "sa", "mes", "tes", "ses", "notre", "votre", "nos", "vos", "leurs",
    "ne", "très", "plus", "trop", "si", "tout", "tous", "toute", "toutes", "chaque",
    "et", "ou", "ni", "mais", "car", "que", "qui", "dont", "où",
    "ai", "as", "a", "avons", "avez", "ont", "avais", "avait", "avaient",
    "suis", "es", "est", "sommes", "êtes", "sont", "étais", "était", "étaient",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "que", "qui", "dont", "où", "parce", "quand", "lorsque", "puisque", "comme", "si", "quoique",
    "mais", "ou", "et", "ni", "donc", "car", "pour", "sans", "pendant", "afin", "avant", "après",
  ]),
  bareConjBeforeComma: setOf(["et", "ou", "mais", "ni", "car", "quand", "lorsque", "si"]),
  elidedProcliticRe: /^(?:l'|d'|c'|j'|m'|n'|qu'|s'|t'|jusqu'|lorsqu'|puisqu'|quoiqu')$/iu,
};

const PT_PROFILE: LanguageGrammarProfile = {
  code: "pt",
  family: "romance",
  nonFinalWords: setOf([
    "o", "a", "os", "as", "um", "uma", "uns", "umas",
    "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas",
    "a", "ao", "aos", "à", "às", "por", "pelo", "pela", "pelos", "pelas",
    "para", "com", "sem", "sob", "sobre", "entre", "até", "desde", "durante", "contra", "perante", "após",
    "me", "te", "se", "nos", "vos", "lhe", "lhes",
    "meu", "minha", "meus", "minhas", "teu", "tua", "teus", "tuas", "seu", "sua", "seus", "suas",
    "nosso", "nossa", "nossos", "nossas", "este", "esta", "estes", "estas", "esse", "essa", "esses", "essas",
    "aquele", "aquela", "aqueles", "aquelas", "cada", "muito", "mais", "tão",
    "não", "nem", "e", "ou", "mas", "porém", "que", "se",
    "é", "são", "foi", "foram", "era", "eram", "está", "estão", "estava", "estavam", "tem", "têm", "tinha", "tinham", "há",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "que", "porque", "quando", "onde", "enquanto", "como", "se", "embora", "mas", "porém", "contudo",
    "e", "ou", "nem", "para", "sem", "durante", "antes", "depois", "até", "desde",
  ]),
  bareConjBeforeComma: setOf(["e", "ou", "mas", "porém", "nem", "quando", "embora", "se"]),
};

const RO_PROFILE: LanguageGrammarProfile = {
  code: "ro",
  family: "romance",
  nonFinalWords: setOf([
    "un", "o", "niște", "al", "a", "ai", "ale", "cel", "cea", "cei", "cele",
    "de", "la", "în", "pe", "cu", "fără", "pentru", "prin", "spre", "sub", "peste", "între", "despre", "din", "dintre", "până",
    "mă", "te", "se", "ne", "vă", "îmi", "îți", "îi", "le", "îl",
    "meu", "mea", "mei", "mele", "tău", "ta", "tăi", "tale", "său", "sa", "săi", "sale", "nostru", "noastră",
    "nu", "nici", "și", "sau", "ori", "dar", "însă", "ci", "că", "să", "care", "foarte", "mai",
    "am", "ai", "are", "avem", "au", "este", "sunt", "era", "erau", "va", "vor",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "că", "să", "care", "pentru", "deoarece", "fiindcă", "când", "unde", "dacă", "deși",
    "dar", "însă", "ci", "și", "sau", "ori", "fără", "înainte", "după",
  ]),
  bareConjBeforeComma: setOf(["și", "sau", "dar", "însă", "ci", "când", "dacă"]),
};

const HT_PROFILE: LanguageGrammarProfile = {
  code: "ht",
  family: "romance",
  nonFinalWords: setOf([
    "yon", "nan", "sou", "anba", "ak", "avèk", "pou", "san", "depi", "pandan", "ant", "kont", "tankou", "jis", "jiska", "dapre", "devan", "dèyè",
    "mwen", "ou", "li", "nou", "yo", "m", "w", "l", "n", "y", "t", "k",
    "pa", "ap", "te", "ta", "pral", "fèk", "poko", "trè", "pi", "chak", "tout", "kèk",
    "epi", "e", "oswa", "swa", "ni", "men", "paske", "piske", "lè", "si", "ke", "ki",
  ]),
  nonInitialWords: setOf(["la", "lan", "a", "an", "nan", "yo"]), // Haitian postposed definite articles!
  clauseStarters: setOf(["paske", "piske", "lè", "si", "menm", "men", "sepandan", "epi", "e", "oswa", "ni", "pou", "san", "pandan", "ke", "ki"]),
  bareConjBeforeComma: setOf(["epi", "e", "oswa", "men", "paske", "piske", "lè", "si"]),
  elidedProcliticRe: /^(?:m'|w'|l'|n'|y'|t'|k'|p')$/iu,
};

// ============================================================================
// 2. GERMANIC FAMILY (日耳曼语族 — en, de, nl 完全隔离)
// ============================================================================

const EN_PROFILE: LanguageGrammarProfile = {
  code: "en",
  family: "germanic",
  // Pure English ONLY (never "i", "die", "son", "van", "do" as foreign collisions)
  nonFinalWords: setOf([
    "a", "an", "the",
    "of", "to", "in", "into", "on", "onto", "at", "by", "for", "with", "from", "without", "within",
    "between", "among", "through", "during", "before", "after", "under", "over", "against", "toward", "towards", "upon",
    "my", "your", "his", "its", "our", "their", "whose",
    "this", "that", "these", "those", "each", "every", "some", "any", "no",
    "and", "or", "nor", "but", "yet",
    "is", "am", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "will", "would", "shall", "should", "can", "could", "may", "might", "must",
    "not", "very", "quite", "rather", "too",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "that", "which", "who", "whom", "whose", "because", "since", "as", "when", "whenever", "where", "wherever",
    "while", "whereas", "if", "unless", "although", "though", "until", "till",
    "but", "yet", "and", "or", "nor", "so", "for", "with", "without", "before", "after", "during",
  ]),
  bareConjBeforeComma: setOf(["and", "or", "but", "nor", "yet", "so", "when", "if", "although", "though"]),
};

const DE_PROFILE: LanguageGrammarProfile = {
  code: "de",
  family: "germanic",
  nonFinalWords: setOf([
    "der", "die", "das", "den", "dem", "des",
    "ein", "eine", "einen", "einem", "einer", "eines",
    "kein", "keine", "keinen", "keinem", "keiner", "keines",
    "in", "im", "an", "am", "auf", "aus", "bei", "beim", "mit", "nach", "seit", "von", "vom",
    "zu", "zum", "zur", "für", "fürs", "durch", "gegen", "ohne", "um", "über", "unter", "vor", "zwischen", "während", "wegen", "trotz",
    "mein", "meine", "meinen", "meinem", "meiner", "dein", "deine", "sein", "seine", "seinen", "seinem",
    "ihr", "ihre", "ihren", "ihrem", "unser", "unsere", "euer", "eure",
    "dieser", "diese", "dieses", "diesen", "diesem", "jeder", "jede", "jedes",
    "und", "oder", "aber", "sondern", "denn", "dass", "weil", "wenn", "als", "ob",
    "sehr", "nicht",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "dass", "weil", "da", "wenn", "als", "ob", "obwohl", "während", "bevor", "nachdem", "seitdem", "sodass", "damit", "um",
    "der", "die", "das", "welche", "welcher", "welches", "wo", "wie", "was",
    "aber", "sondern", "doch", "jedoch", "denn", "und", "oder",
  ]),
  bareConjBeforeComma: setOf(["und", "oder", "aber", "sondern", "denn"]),
};

const NL_PROFILE: LanguageGrammarProfile = {
  code: "nl",
  family: "germanic",
  nonFinalWords: setOf([
    "de", "het", "een", "'s", "'t",
    "van", "in", "op", "aan", "met", "voor", "door", "over", "onder", "bij", "naar", "uit", "tot", "om", "zonder", "tegen", "tussen", "tijdens", "sinds", "vanaf",
    "mijn", "jouw", "uw", "zijn", "haar", "ons", "onze", "jullie", "hun",
    "deze", "dit", "die", "dat", "elk", "elke", "ieder", "iedere",
    "en", "of", "maar", "want", "omdat", "als", "wanneer", "terwijl", "hoewel",
    "niet", "geen", "zeer", "heel", "erg",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "dat", "die", "wat", "wie", "waar", "omdat", "doordat", "zodat", "als", "wanneer", "toen", "terwijl", "hoewel", "voordat", "nadat",
    "maar", "want", "en", "of", "voor", "zonder", "tijdens",
  ]),
  bareConjBeforeComma: setOf(["en", "of", "maar", "want"]),
  elidedProcliticRe: /^(?:'s|'t|'n)$/iu,
};

// ============================================================================
// 3. SLAVIC & BALTIC FAMILY (斯拉夫与波罗的语族 — 各语种独立)
// ============================================================================

const RU_PROFILE: LanguageGrammarProfile = {
  code: "ru",
  family: "slavic_baltic",
  nonFinalWords: setOf([
    "в", "во", "на", "с", "со", "к", "ко", "по", "из", "изо", "за", "от", "ото", "до", "у", "о", "об", "обо",
    "без", "безо", "для", "при", "про", "над", "надо", "под", "подо", "перед", "передо", "через", "сквозь", "между", "среди", "ради", "около", "вокруг", "после", "кроме",
    "не", "ни", "и", "да", "или", "либо", "но", "а", "что", "чтобы", "как",
    "мой", "моя", "моё", "мои", "твой", "твоя", "свой", "своя", "свои", "наш", "наша", "наши", "ваш", "ваша", "их", "его", "её",
    "этот", "эта", "это", "эти", "тот", "та", "те", "весь", "вся", "всё", "все", "очень", "самый", "самая", "самые",
  ]),
  nonInitialWords: setOf(["ли", "же", "бы", "б"]), // Russian enclitic particles never start a line!
  clauseStarters: setOf([
    "что", "чтобы", "когда", "где", "куда", "откуда", "если", "потому", "так", "хотя", "пока", "будто", "словно",
    "который", "которая", "которое", "которые", "которого", "которой", "которых",
    "но", "однако", "зато", "а", "или", "либо", "и",
  ]),
  bareConjBeforeComma: setOf(["и", "а", "но", "или"]),
};

const UK_PROFILE: LanguageGrammarProfile = {
  code: "uk",
  family: "slavic_baltic",
  nonFinalWords: setOf([
    "в", "у", "уві", "на", "з", "із", "зі", "зо", "до", "від", "од", "по", "за", "під", "підо", "над", "наді",
    "при", "про", "для", "без", "через", "крізь", "між", "поміж", "перед", "серед", "заради", "біля", "коло", "після", "крім",
    "не", "ні", "і", "й", "та", "або", "чи", "але", "а", "що", "щоб", "як",
    "мій", "моя", "моє", "мої", "твій", "твоя", "свій", "своя", "свої", "наш", "наша", "наші", "ваш", "його", "її", "їхній",
    "цей", "ця", "це", "ці", "той", "та", "ті", "весь", "вся", "все", "всі", "дуже", "найбільш",
  ]),
  nonInitialWords: setOf(["ж", "же", "б", "би", "чи"]),
  clauseStarters: setOf([
    "що", "щоб", "коли", "де", "куди", "якщо", "тому", "бо", "хоча", "хоч", "поки", "мов", "немов",
    "який", "яка", "яке", "які", "котрий", "котра", "котрі",
    "але", "проте", "однак", "зате", "а", "або", "чи", "і", "й", "та",
  ]),
  bareConjBeforeComma: setOf(["і", "й", "та", "а", "але", "або"]),
};

const BG_PROFILE: LanguageGrammarProfile = {
  code: "bg",
  family: "slavic_baltic",
  // Note: Bulgarian short possessives (ми, ти, му, й, ѝ, ни, ви, им, си) are post-nominal enclitics ("съпругата ми@", "дома си@")
  // and reflexive "се" can follow gerunds ("страхувайки се@"), so they must NOT be unconditionally banned in nonFinalWords!
  nonFinalWords: setOf([
    "в", "във", "на", "с", "със", "към", "по", "от", "за", "до", "у", "о", "без", "заради", "при", "над", "под", "пред", "през", "между", "сред", "след", "освен",
    "не", "ни", "нито", "и", "или", "но", "а", "че", "да", "ще",
    "мой", "моя", "мои", "твой", "свой", "наш", "ваш", "този", "тази", "това", "тези", "много", "най",
  ]),
  nonInitialWords: setOf(["ли", "бе"]),
  clauseStarters: setOf([
    "че", "защото", "когато", "където", "ако", "макар", "докато", "за", "който", "която", "което", "които",
    "но", "обаче", "а", "или", "и", "нито",
  ]),
  bareConjBeforeComma: setOf(["и", "а", "но", "или"]),
};

const SR_HR_WORDS = {
  // Note: Serbian/Croatian Wackernagel 2nd-position clitics (je, sam, si, smo, ste, su, se, bi, mi, ga...) attach to their LEFT host
  // ("osuđena je@", "ćerka je@", "supruga i ja smo@", "Dijagnostikovano mi je@") — they belong in nonInitial, NOT nonFinal!
  nonFinal: setOf([
    "u", "na", "s", "sa", "k", "ka", "po", "iz", "za", "od", "do", "o", "bez", "radi", "pri", "nad", "pod", "pred", "kroz", "među", "između", "posle", "poslije", "osim",
    "ne", "ni", "niti", "i", "ili", "a", "pa", "te", "ali", "nego", "već", "da", "kako",
    "moj", "moja", "moje", "tvoj", "svoj", "svoja", "naš", "naša", "vaš", "ovaj", "ova", "ovo", "taj", "ta", "to", "vrlo", "veoma",
  ]),
  nonInitial: setOf([
    "li", "je", "sam", "si", "smo", "ste", "su",
    "ću", "ćeš", "će", "ćemo", "ćete",
    "bih", "bi", "bismo", "biste",
    "se", "mi", "ti", "mu", "joj", "nam", "vam", "im", "ga", "ju",
  ]),
  starters: setOf([
    "da", "kako", "jer", "zato", "kada", "kad", "gde", "gdje", "ako", "iako", "dok", "koji", "koja", "koje", "ko", "što",
    "ali", "nego", "već", "međutim", "ili", "i", "a", "pa", "te", "niti",
  ]),
  conjComma: setOf(["i", "a", "pa", "ali", "ili", "nego", "već"]),
};

const SR_PROFILE: LanguageGrammarProfile = {
  code: "sr",
  family: "slavic_baltic",
  nonFinalWords: SR_HR_WORDS.nonFinal,
  nonInitialWords: SR_HR_WORDS.nonInitial,
  clauseStarters: SR_HR_WORDS.starters,
  bareConjBeforeComma: SR_HR_WORDS.conjComma,
};

const HR_PROFILE: LanguageGrammarProfile = {
  code: "hr",
  family: "slavic_baltic",
  nonFinalWords: SR_HR_WORDS.nonFinal,
  nonInitialWords: SR_HR_WORDS.nonInitial,
  clauseStarters: SR_HR_WORDS.starters,
  bareConjBeforeComma: SR_HR_WORDS.conjComma,
};

const PL_PROFILE: LanguageGrammarProfile = {
  code: "pl",
  family: "slavic_baltic",
  nonFinalWords: setOf([
    "w", "we", "z", "ze", "na", "do", "od", "ode", "po", "za", "o", "u", "przy", "dla", "bez", "beze", "przez", "przeze", "nad", "nade", "pod", "pode", "przed", "przede", "między", "wśród", "wobec", "według", "poza", "mimo",
    "nie", "ani", "i", "a", "oraz", "lub", "albo", "ale", "lecz", "że", "żeby", "aby", "by",
    "mój", "moja", "moje", "twój", "swój", "swoja", "swoje", "nasz", "nasza", "wasz", "ten", "ta", "to", "ci", "te", "bardzo",
  ]),
  nonInitialWords: setOf(["się", "by", "żeby"]),
  clauseStarters: setOf([
    "że", "żeby", "aby", "ponieważ", "bo", "gdyż", "kiedy", "gdy", "gdzie", "jeśli", "jeżeli", "choć", "chociaż", "dopóki",
    "który", "która", "które", "którzy", "ale", "lecz", "jednak", "więc", "dlatego", "lub", "albo", "i", "a", "oraz", "ani",
  ]),
  bareConjBeforeComma: setOf(["i", "a", "oraz", "ale", "lecz", "lub", "albo"]),
};

const SK_PROFILE: LanguageGrammarProfile = {
  code: "sk",
  family: "slavic_baltic",
  nonFinalWords: setOf([
    "v", "vo", "z", "zo", "s", "so", "k", "ku", "na", "do", "od", "po", "za", "o", "u", "pri", "pre", "bez", "cez", "nad", "pod", "pred", "medzi", "okrem", "počas",
    "nie", "ani", "a", "i", "aj", "alebo", "ale", "no", "že", "aby", "keď", "ak",
    "môj", "moja", "moje", "tvoj", "svoj", "náš", "váš", "tento", "táto", "toto", "veľmi",
  ]),
  nonInitialWords: setOf(["sa", "si", "by", "som", "sme", "ste"]),
  clauseStarters: setOf([
    "že", "aby", "pretože", "lebo", "keď", "kde", "ak", "hoci", "kým", "ktorý", "ktorá", "ktoré", "ktorí",
    "ale", "avšak", "preto", "alebo", "a", "aj", "ani",
  ]),
  bareConjBeforeComma: setOf(["a", "ale", "alebo", "ani"]),
};

const LT_PROFILE: LanguageGrammarProfile = {
  code: "lt",
  family: "slavic_baltic",
  nonFinalWords: setOf([
    "į", "iš", "su", "be", "nuo", "iki", "po", "prie", "už", "ant", "per", "pro", "apie", "pas", "tarp", "prieš", "dėl", "pagal", "link", "virš",
    "ne", "nė", "nei", "ir", "ar", "arba", "bet", "o", "kad", "jog", "kai", "jei", "jeigu", "labai",
    "mano", "tavo", "savo", "mūsų", "jūsų", "jų", "jo", "jos",
    "šis", "ši", "šie", "šios", "tas", "ta", "tie", "tos", "visas", "visa", "visi", "kiekvienas", "kiekviena",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "kad", "jog", "nes", "kadangi", "kai", "kada", "kur", "jei", "jeigu", "nors", "kol", "kuris", "kuri", "kurie", "kurios",
    "bet", "tačiau", "todėl", "o", "arba", "ar", "ir", "nei",
  ]),
  bareConjBeforeComma: setOf(["ir", "bet", "o", "ar", "arba", "tačiau"]),
};

// ============================================================================
// 4. HELLENIC FAMILY (希腊语族 — el)
// ============================================================================

const EL_PROFILE: LanguageGrammarProfile = {
  code: "el",
  family: "hellenic",
  nonFinalWords: setOf([
    "ο", "η", "το", "οι", "τα", "του", "της", "των", "τον", "την", "τους", "τις",
    "ένας", "μια", "μία", "ένα", "ενός", "μιας",
    "σε", "στον", "στην", "στη", "στο", "στους", "στις", "στα",
    "με", "για", "από", "προς", "κατά", "μετά", "παρά", "αντί", "χωρίς", "μέχρι", "ως", "καθώς",
    "δεν", "μη", "μην", "θα", "να", "ας", "πολύ", "πιο",
    "και", "κι", "ή", "αλλά", "μα", "ότι", "πως", "που",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "ότι", "πως", "που", "επειδή", "διότι", "γιατί", "όταν", "όπου", "ενώ", "αν", "εάν", "αν", "παρόλο", "ώστε", "για",
    "αλλά", "όμως", "ωστόσο", "και", "κι", "ή", "ούτε", "μήτε",
  ]),
  bareConjBeforeComma: setOf(["και", "κι", "ή", "αλλά", "μα"]),
  elidedProcliticRe: /^(?:σ'|μ'|τ'|δ'|θ'|ν'|κ'|απ'|κατ'|μετ'|παρ'|αντ')$/iu,
};

// ============================================================================
// 5. AUSTRONESIAN FAMILY (南岛语系 — id, tl 完全隔离)
// ============================================================================

const ID_PROFILE: LanguageGrammarProfile = {
  code: "id",
  family: "austronesian",
  nonFinalWords: setOf([
    "di", "ke", "dari", "pada", "kepada", "daripada", "untuk", "bagi", "dengan", "tanpa",
    "dalam", "antar", "antara", "oleh", "tentang", "terhadap", "mengenai",
    "sejak", "semenjak", "selama", "sampai", "hingga", "menuju", "melalui", "lewat", "demi", "akibat", "selain", "kecuali", "beserta",
    "seperti", "bagaikan", "bagai", "layaknya", "ibarat",
    "yang", "dan", "atau", "serta", "maupun", "tetapi", "tapi", "namun", "melainkan", "padahal", "sedangkan",
    "karena", "sebab", "jika", "kalau", "bila", "apabila", "ketika", "saat", "sewaktu", "tatkala",
    "sambil", "seraya", "selagi", "sementara", "sebelum", "sesudah", "setelah", "agar", "supaya", "sehingga",
    "meskipun", "walaupun", "biarpun", "kendati", "seolah", "seolah-olah", "seakan", "seakan-akan",
    "apakah", "mengapa", "kenapa", "bagaimana", "kapan", "siapa",
    "tidak", "tak", "tiada", "bukan", "belum", "jangan",
    "akan", "telah", "sudah", "sedang", "masih", "pernah", "harus", "wajib", "perlu", "dapat", "bisa", "ingin", "mau", "hendak", "boleh",
    "sangat", "amat", "paling", "lebih", "kurang", "terlalu", "begitu", "cukup", "agak", "makin", "semakin", "kian", "hanya", "cuma", "justru", "bahkan", "malah",
    "para", "kaum", "sang", "si", "seorang", "sebuah", "seekor", "sehelai", "sepotong", "sebutir", "sepucuk", "sekelompok", "sejumlah", "serangkaian",
    "suatu", "setiap", "tiap", "tiap-tiap", "semua", "seluruh", "segala", "segenap", "beberapa", "berbagai", "bermacam", "bermacam-macam",
  ]),
  nonInitialWords: setOf(["pun", "lah", "kah"]),
  clauseStarters: setOf([
    "karena", "sebab", "ketika", "saat", "sewaktu", "tatkala", "waktu",
    "jika", "kalau", "bila", "apabila", "meskipun", "walaupun", "biarpun", "padahal", "sedangkan", "sementara",
    "tetapi", "tapi", "namun", "melainkan", "sehingga", "agar", "supaya", "untuk", "demi", "dengan", "tanpa",
    "sebelum", "sesudah", "setelah", "selama", "sejak", "sampai", "hingga", "melalui", "terhadap", "tentang", "seperti", "bagaikan",
    "serta", "maupun", "lalu", "kemudian", "dan", "atau",
  ]),
  bareConjBeforeComma: setOf(["dan", "atau", "tetapi", "tapi", "namun", "lalu", "kemudian", "bahkan", "jadi"]),
};

const TL_PROFILE: LanguageGrammarProfile = {
  code: "tl",
  family: "austronesian",
  nonFinalWords: setOf([
    "ang", "ng", "mga", "sa", "si", "sina", "ni", "nina", "kay", "kina",
    "para", "mula", "hanggang", "tungkol", "ayon", "laban", "bukod", "bilang", "nang", "na",
    "at", "o", "pero", "ngunit", "subalit", "dahil", "sapagkat", "kapag", "kung", "habang", "upang",
    "hindi", "huwag", "wala", "walang", "may", "mayroon", "mas", "napaka", "bawat", "lahat",
  ]),
  nonInitialWords: setOf(["ba", "po", "ho", "din", "rin", "daw", "raw", "lang", "lamang", "na", "pa", "man"]),
  clauseStarters: setOf([
    "dahil", "sapagkat", "kapag", "kung", "habang", "samantalang", "kahit", "bagaman", "upang", "para",
    "pero", "ngunit", "subalit", "kaya", "at", "o",
  ]),
  bareConjBeforeComma: setOf(["at", "o", "pero", "ngunit", "subalit"]),
};

// ============================================================================
// 6. URALIC FAMILY (乌拉尔语系 — hu)
// ============================================================================

const HU_PROFILE: LanguageGrammarProfile = {
  code: "hu",
  family: "uralic",
  // Note: "meg" is commonly a postposed verbal particle in Hungarian negative/modal clauses ("nem ismerhetik meg@", "nem szabadulhatnak meg@")
  // and must NOT be banned at line end!
  nonFinalWords: setOf([
    "a", "az", "egy", "és", "s", "vagy", "de", "hanem", "mert", "hogy", "ha", "amikor", "amíg", "ahogy", "mint",
    "nem", "ne", "sem", "se", "nagyon", "igen", "túl", "minden", "sok", "néhány",
    "ez", "az", "ezt", "azt", "ilyen", "olyan",
  ]),
  // Hungarian uses postpositions (névutók) AFTER the noun and postposed verbal particles (észre)!
  nonInitialWords: setOf([
    "alatt", "felett", "fölött", "előtt", "mögött", "mellett", "között", "körül", "után", "közben",
    "miatt", "miatta", "miattam", "miattuk", "helyett", "nélkül", "nélküle", "nélkülem", "nélküled", "nélkülünk", "nélkülük",
    "szerint", "által", "iránt", "iránta", "felé", "ellen", "ellenére", "végett", "számára", "részére",
    "észre",
  ]),
  clauseStarters: setOf([
    "hogy", "mert", "mivel", "amikor", "mikor", "ahol", "amíg", "míg", "ha", "habár", "bár", "noha", "mint",
    "aki", "akik", "ami", "amik", "amely", "amelyek", "de", "azonban", "viszont", "hanem", "ezért", "és", "vagy",
  ]),
  bareConjBeforeComma: setOf(["és", "vagy", "de", "hanem"]),
};

// ============================================================================
// 7. AFROASIATIC RTL FAMILY (闪含语系 — ar, he)
// ============================================================================

const AR_PROFILE: LanguageGrammarProfile = {
  code: "ar",
  family: "afroasiatic",
  nonFinalWords: setOf([
    "في", "من", "إلى", "على", "عن", "مع", "بين", "حتى", "منذ", "خلال", "بدون", "دون", "ضد", "نحو", "تحت", "فوق", "أمام", "خلف", "حول", "بعد", "قبل", "عند",
    "أن", "إن", "أنّ", "إنّ", "كي", "لكي", "لو", "إذا", "عندما", "حيث", "التي", "الذي", "الذين", "اللواتي",
    "لا", "لم", "لن", "ما", "ليس", "ليست", "كان", "كانت", "كانوا", "قد", "لقد", "سوف",
    "هذا", "هذه", "هؤلاء", "ذلك", "تلك", "كل", "بعض", "أي",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "لأن", "لأنه", "لأنها", "عندما", "حين", "حيث", "إذا", "لو", "رغم", "لكي", "حتى", "لكن", "ولكن", "بل", "أو", "أم", "ثم", "الذي", "التي", "الذين",
  ]),
  bareConjBeforeComma: setOf(["و", "أو", "لكن", "ولكن", "بل"]),
};

const HE_PROFILE: LanguageGrammarProfile = {
  code: "he",
  family: "afroasiatic",
  nonFinalWords: setOf([
    "של", "את", "על", "אל", "מן", "עם", "בין", "בלי", "ללא", "לפני", "אחרי", "תחת", "מעל", "מול", "נגד", "בעד", "דרך", "תוך", "למען", "بגלל", "בגלל", "למרות",
    "לא", "אל", "אין", "גם", "רק", "כל", "כמה", "הרבה", "מאוד", "יותר",
    "או", "אבל", "אך", "אולם", "כי", "אם", "כאשר", "כש", "אשר",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "כי", "מפני", "בגלל", "כאשר", "כש", "אם", "למרות", "אף", "כדי", "למען", "אשר", "אבל", "אך", "אולם", "או",
  ]),
  bareConjBeforeComma: setOf(["או", "אבל", "אך"]),
};

// ============================================================================
// 8. INDO-ARYAN FAMILY (印欧-印度雅利安语支 — hi, ne 后置词严禁放行首!)
// ============================================================================

const HI_PROFILE: LanguageGrammarProfile = {
  code: "hi",
  family: "indo_aryan",
  nonFinalWords: setOf([
    "एक", "यह", "वह", "ये", "वे", "इस", "उस", "इन", "उन", "मेरा", "मेरी", "मेरे", "हमारा", "हमारी", "हमारे", "अपना", "अपनी", "अपने",
    "हर", "प्रत्येक", "सभी", "सब", "कुछ", "कोई", "बहुत", "अति", "बड़ा", "बड़ी",
    "और", "या", "अथवा", "लेकिन", "परंतु", "किंतु", "मगर", "कि", "क्योंकि", "जब", "यदि", "अगर",
  ]),
  // Hindi postpositions & auxiliaries must stay attached to the preceding noun/verb!
  nonInitialWords: setOf([
    "में", "पर", "से", "को", "का", "की", "के", "ने", "तक", "द्वारा", "लिए", "साथ", "बिना", "अंदर", "बाहर", "ऊपर", "नीचे", "सामने", "पीछे",
    "भी", "ही", "तो", "है", "हैं", "था", "थी", "थे", "हूँ", "हो",
  ]),
  clauseStarters: setOf([
    "कि", "क्योंकि", "चूँकि", "जब", "जहाँ", "यदि", "अगर", "यद्यपि", "हालाँकि", "ताकि", "जिससे", "जो", "जिसने", "जिसे",
    "लेकिन", "परंतु", "किंतु", "मगर", "फिर", "इसलिए", "और", "या", "अथवा",
  ]),
  bareConjBeforeComma: setOf(["और", "या", "लेकिन", "परंतु", "किंतु"]),
};

const NE_PROFILE: LanguageGrammarProfile = {
  code: "ne",
  family: "indo_aryan",
  nonFinalWords: setOf([
    "एक", "यो", "त्यो", "यी", "ती", "यस", "त्यस", "मेरो", "मेरी", "मेरा", "हाम्रो", "आफ्नो", "आफ्नी", "आफ्ना",
    "हरेक", "प्रत्येक", "सबै", "केही", "कुनै", "धेरै", "अति",
    "र", "वा", "अथवा", "तर", "कि", "किनभने", "जब", "यदि",
  ]),
  nonInitialWords: setOf([
    "मा", "लाई", "ले", "को", "का", "की", "बाट", "देखि", "सम्म", "द्वारा", "लागि", "सँग", "बिना", "भित्र", "बाहिर",
    "पनि", "नै", "त", "छ", "छन्", "थियो", "थिइन्", "थिए", "हो", "हुन्",
  ]),
  clauseStarters: setOf([
    "कि", "किनभने", "किनकि", "जब", "जहाँ", "यदि", "यद्यपि", "ताकि", "जसले", "जसलाई", "जो",
    "तर", "तैपनि", "त्यसैले", "र", "वा", "अथवा",
  ]),
  bareConjBeforeComma: setOf(["र", "वा", "तर"]),
};

// ============================================================================
// 9. SOUTHEAST ASIAN, EAST ASIAN, CAUCASIAN & BANTU FAMILIES
// ============================================================================

const VI_PROFILE: LanguageGrammarProfile = {
  code: "vi",
  family: "austroasiatic",
  nonFinalWords: setOf([
    "của", "cho", "với", "trong", "trên", "dưới", "tại", "từ", "đến", "về", "để", "bằng", "theo", "qua", "giữa", "ngoài", "trước", "sau",
    "vì", "do", "bởi", "nhưng", "mà", "hoặc", "hay", "và", "khi", "nếu", "tuy", "dù", "rằng", "là",
    "đã", "đang", "sẽ", "vẫn", "còn", "hãy", "đừng", "chớ", "không", "chẳng", "chưa", "rất", "quá", "lắm",
    "các", "những", "một", "mỗi", "mọi", "tất", "sự", "việc", "cuộc", "người",
  ]),
  nonInitialWords: setOf(["này", "đó", "ấy", "kia", "nọ", "ạ", "nhé", "nhỉ", "chứ"]),
  clauseStarters: setOf([
    "vì", "bởi", "do", "khi", "lúc", "nếu", "tuy", "dù", "mặc", "để", "rằng", "mà", "nên", "cho",
    "nhưng", "song", "tuy nhiên", "hoặc", "hay", "và",
  ]),
  bareConjBeforeComma: setOf(["và", "hoặc", "hay", "nhưng"]),
};

const HMN_SHARED = {
  nonFinal: setOf([
    "rau", "ntawm", "hauv", "saum", "nrog", "los", "mus", "txog", "tim", "pem", "nram",
    "vim", "yog", "tias", "thiab", "lossis", "tabsis", "tsis", "txhob", "tau", "yuav", "tabtom", "mas",
    "lub", "tus", "cov", "tej", "ib", "ob", "peb", "txhua", "kuv", "koj", "nws", "peb", "nej", "lawv",
  ]),
  starters: setOf([
    "vim", "yog", "thaum", "chaw", "uas", "kom", "txawm", "tabsis", "thiab", "lossis", "mas", "ces",
  ]),
  conjComma: setOf(["thiab", "lossis", "tabsis"]),
};

const HMN_PROFILE: LanguageGrammarProfile = {
  code: "hmn",
  family: "hmong_mien",
  nonFinalWords: HMN_SHARED.nonFinal,
  nonInitialWords: EMPTY_SET,
  clauseStarters: HMN_SHARED.starters,
  bareConjBeforeComma: HMN_SHARED.conjComma,
};

const HMN_REPORT_PROFILE: LanguageGrammarProfile = {
  code: "hmn-report",
  family: "hmong_mien",
  nonFinalWords: HMN_SHARED.nonFinal,
  nonInitialWords: EMPTY_SET,
  clauseStarters: HMN_SHARED.starters,
  bareConjBeforeComma: HMN_SHARED.conjComma,
};

const SW_PROFILE: LanguageGrammarProfile = {
  code: "sw",
  family: "bantu",
  nonFinalWords: setOf([
    "ya", "wa", "za", "la", "cha", "vya", "pa", "kwa", "na", "katika", "kwenye", "kutoka", "hadi", "mpaka", "bila", "kama", "kuhusu", "dhidi", "kabla", "baada", "wakati",
    "ili", "kwamba", "kuwa", "lakini", "bali", "au", "ama", "wala", "ingawa", "ikiwa", "endapo",
    "si", "ni", "sana", "zaidi", "kila", "wote", "zote", "yote",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf([
    "kwamba", "kuwa", "kwa", "wakati", "ikiwa", "endapo", "ingawa", "ijapokuwa", "ili", "lakini", "bali", " hata", "au", "ama", "wala", "na",
  ]),
  bareConjBeforeComma: setOf(["na", "au", "ama", "lakini", "bali"]),
};

const MN_PROFILE: LanguageGrammarProfile = {
  code: "mn",
  family: "mongolic",
  nonFinalWords: setOf(["бол", "ба", "бөгөөд", "эсвэл", "харин", "гэвч", "учир", "хэрэв", "маш", "тун", "хамгийн", "энэ", "тэр", "эдгээр", "тэдгээр", "бүх", "аливаа"]),
  nonInitialWords: setOf(["нь", "л", "ч", "юм", "билээ", "ажээ", "тул", "учраас", "дээр", "доор", "дотор", "гадна", "өмнө", "дараа", "тухай", "төлөө", "хамт"]),
  clauseStarters: setOf(["харин", "гэвч", "боловч", "учир", "хэрэв", "хэдийгээр", "тиймээс", "иймд", "бөгөөд", "ба", "эсвэл"]),
  bareConjBeforeComma: setOf(["ба", "бөгөөд", "эсвэл", "харин", "гэвч"]),
};

const HY_PROFILE: LanguageGrammarProfile = {
  code: "hy",
  family: "armenian",
  nonFinalWords: setOf([
    "և", "ու", "կամ", "բայց", "իսկ", "սակայն", "այլ",
    "որ", "թե", "եթե", "երբ", "մինչ", "մինչև", "որպեսզի", "որովհետև", "քանի",
    "ոչ", "մի", "չի", "շատ", "ավելի", "ամենից",
    "այս", "այդ", "այն", "ամեն", "բոլոր", "յուրաքանչյուր",
    "առանց", "ըստ", "դեպի", "վասն", "հանուն", "ի", "առ",
  ]),
  nonInitialWords: setOf([
    "է", "են", "էր", "էին", "եմ", "ես", "ենք", "եք",
    "համար", "մասին", "հետ", "մեջ", "վրա", "տակ", "մոտ", "առաջ", "հետո", "միջև", "փոխարեն", "պատճառով",
  ]),
  clauseStarters: setOf(["որ", "որպեսզի", "որովհետև", "քանի", "երբ", "որտեղ", "եթե", "թեև", "բայց", "իսկ", "սակայն", "այլ", "կամ", "և", "ու"]),
  bareConjBeforeComma: setOf(["և", "ու", "կամ", "բայց", "իսկ", "սակայն"]),
};

const KA_PROFILE: LanguageGrammarProfile = {
  code: "ka",
  family: "kartvelian",
  nonFinalWords: setOf([
    "და", "ან", "მაგრამ", "ხოლო", "არამედ", "თუმცა",
    "რომ", "რადგან", "რათა", "როცა", "როდესაც", "სადაც", "თუ", "თითქოს",
    "არ", "ვერ", "ნუ", "აღარ", "ვეღარ",
    "ძალიან", "უფრო", "ყველაზე",
    "ეს", "ის", "ამ", "იმ", "ასეთი", "ისეთი", "ყველა", "ყოველი", "თითოეული",
    "ჩემი", "შენი", "მისი", "ჩვენი", "თქვენი", "მათი",
  ]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf(["რომ", "რადგან", "რათა", "როცა", "როდესაც", "სადაც", "თუ", "თუმცა", "მაგრამ", "ხოლო", "არამედ", "ან", "და"]),
  bareConjBeforeComma: setOf(["და", "ან", "მაგრამ", "ხოლო", "არამედ"]),
};

const JA_PROFILE: LanguageGrammarProfile = {
  code: "ja",
  family: "japonic",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: setOf(["は", "が", "を", "に", "で", "と", "へ", "や", "の", "も", "か", "ね", "よ", "な"]),
  clauseStarters: EMPTY_SET,
  bareConjBeforeComma: EMPTY_SET,
};

const KO_PROFILE: LanguageGrammarProfile = {
  code: "ko",
  family: "koreanic",
  nonFinalWords: setOf(["매우", "아주", "가장", "너무", "더", "안", "못", "이", "그", "저", "모든", "각", "어떤", "무슨"]),
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf(["그리고", "그러나", "하지만", "그렇지만", "그래서", "따라서", "왜냐하면", "만약", "비록", "또는", "혹은"]),
  bareConjBeforeComma: EMPTY_SET,
};

const TH_PROFILE: LanguageGrammarProfile = {
  code: "th",
  family: "kra_dai",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf(["เพราะ", "เพราะว่า", "เมื่อ", "ถ้า", "หาก", "แม้ว่า", "แต่", "ทว่า", "ดังนั้น", "เพื่อ", "และ", "หรือ"]),
  bareConjBeforeComma: EMPTY_SET,
};

const LO_PROFILE: LanguageGrammarProfile = {
  code: "lo",
  family: "kra_dai",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: EMPTY_SET,
  clauseStarters: setOf(["ເພາະວ່າ", "ເມື່ອ", "ຖ້າ", "ເຖິງແມ່ນວ່າ", "ແຕ່", "ດັ່ງນັ້ນ", "ເພື່ອ", "ແລະ", "ຫຼື"]),
  bareConjBeforeComma: EMPTY_SET,
};

const MY_PROFILE: LanguageGrammarProfile = {
  code: "my",
  family: "sino_tibetan",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: EMPTY_SET,
  clauseStarters: EMPTY_SET,
  bareConjBeforeComma: EMPTY_SET,
};

const KM_PROFILE: LanguageGrammarProfile = {
  code: "km",
  family: "austroasiatic",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: EMPTY_SET,
  clauseStarters: EMPTY_SET,
  bareConjBeforeComma: EMPTY_SET,
};

const PROFILES_BY_CODE: Readonly<Record<string, LanguageGrammarProfile>> = {
  es: ES_PROFILE,
  it: IT_PROFILE,
  fr: FR_PROFILE,
  pt: PT_PROFILE,
  ro: RO_PROFILE,
  ht: HT_PROFILE,
  en: EN_PROFILE,
  de: DE_PROFILE,
  nl: NL_PROFILE,
  ru: RU_PROFILE,
  uk: UK_PROFILE,
  bg: BG_PROFILE,
  sr: SR_PROFILE,
  hr: HR_PROFILE,
  pl: PL_PROFILE,
  sk: SK_PROFILE,
  lt: LT_PROFILE,
  el: EL_PROFILE,
  id: ID_PROFILE,
  tl: TL_PROFILE,
  hu: HU_PROFILE,
  ar: AR_PROFILE,
  he: HE_PROFILE,
  hi: HI_PROFILE,
  ne: NE_PROFILE,
  vi: VI_PROFILE,
  hmn: HMN_PROFILE,
  "hmn-report": HMN_REPORT_PROFILE,
  sw: SW_PROFILE,
  mn: MN_PROFILE,
  hy: HY_PROFILE,
  ka: KA_PROFILE,
  ja: JA_PROFILE,
  ko: KO_PROFILE,
  th: TH_PROFILE,
  lo: LO_PROFILE,
  my: MY_PROFILE,
  km: KM_PROFILE,
};

const FALLBACK_EMPTY_PROFILE: LanguageGrammarProfile = {
  code: "unknown",
  family: "germanic",
  nonFinalWords: EMPTY_SET,
  nonInitialWords: EMPTY_SET,
  clauseStarters: EMPTY_SET,
  bareConjBeforeComma: EMPTY_SET,
};

/**
 * Resolve the isolated grammar profile for a given `spec.code`.
 * Unknown custom languages receive an empty profile (zero foreign lexical pollution).
 */
export function getLanguageGrammarProfile(code: string): LanguageGrammarProfile {
  const key = (code || "").trim().toLowerCase();
  return PROFILES_BY_CODE[key] ?? FALLBACK_EMPTY_PROFILE;
}
