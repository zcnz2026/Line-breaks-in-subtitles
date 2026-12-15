import { GeminiAbortedError, type GeminiPoolClient } from "../ai/gemini-client";
import type { LineBreakLanguageSpec } from "../linebreak/types";
import { diagLog } from "../platform/diag-log";
import type { QaAnalyzedRow } from "./types";

export type PinyinStrategy = "local" | "ai" | "none";

const LOCAL_PINYIN_LANGS = new Set([
  "ru",
  "uk",
  "bg",
  "mn",
  "el",
  "ko",
  "hi",
  "ne",
  "hy",
  "ka",
]);

const AI_PINYIN_LANGS = new Set([
  "th",
  "my",
  "km",
  "lo",
  "ja",
  "ar",
  "he",
]);

export function getPinyinStrategyForLang(langCode: string): PinyinStrategy {
  if (LOCAL_PINYIN_LANGS.has(langCode)) return "local";
  if (AI_PINYIN_LANGS.has(langCode)) return "ai";
  return "none";
}

// --- Deterministic transliteration maps (aligned with Lexilogos / standard romanization) ---

const RU_MAP: Record<string, string> = {
  А: "A", Б: "B", В: "V", Г: "G", Д: "D", Е: "E", Ё: "Yo", Ж: "Zh", З: "Z",
  И: "I", Й: "Y", К: "K", Л: "L", М: "M", Н: "N", О: "O", П: "P", Р: "R",
  С: "S", Т: "T", У: "U", Ф: "F", Х: "Kh", Ц: "Ts", Ч: "Ch", Ш: "Sh", Щ: "Shch",
  Ъ: "", Ы: "Y", Ь: "'", Э: "E", Ю: "Yu", Я: "Ya",
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "'", э: "e", ю: "yu", я: "ya",
};

const UK_MAP: Record<string, string> = {
  ...RU_MAP,
  Г: "H", г: "h", Ґ: "G", ґ: "g", Є: "Ye", є: "ye", И: "Y", и: "y",
  І: "I", і: "i", Ї: "Yi", ї: "yi",
};

const BG_MAP: Record<string, string> = {
  ...RU_MAP,
  Ъ: "A", ъ: "a", Щ: "Sht", щ: "sht", Х: "H", х: "h", Ь: "y", ь: "y",
};

const MN_MAP: Record<string, string> = {
  ...RU_MAP,
  Ө: "Ö", ө: "ö", Ү: "Ü", ү: "ü",
};

const EL_MAP: Record<string, string> = {
  Α: "A", Ά: "A", Β: "V", Γ: "G", Δ: "D", Ε: "E", Έ: "E", Ζ: "Z", Η: "I", Ή: "I",
  Θ: "Th", Ι: "I", Ί: "I", Ϊ: "I", Κ: "K", Λ: "L", Μ: "M", Ν: "N", Ξ: "X",
  Ο: "O", Ό: "O", Π: "P", Ρ: "R", Σ: "S", Τ: "T", Υ: "Y", Ύ: "Y", Ϋ: "Y",
  Φ: "F", Χ: "Ch", Ψ: "Ps", Ω: "O", Ώ: "O",
  α: "a", ά: "a", β: "v", γ: "g", δ: "d", ε: "e", έ: "e", ζ: "z", η: "i", ή: "i",
  θ: "th", ι: "i", ί: "i", ϊ: "i", ΐ: "i", κ: "k", λ: "l", μ: "m", ν: "n", ξ: "x",
  ο: "o", ό: "o", π: "p", ρ: "r", σ: "s", ς: "s", τ: "t", υ: "y", ύ: "y", ϋ: "y", ΰ: "y",
  φ: "f", χ: "ch", ψ: "ps", ω: "o", ώ: "o",
};

const HY_MAP: Record<string, string> = {
  Ա: "A", Բ: "B", Գ: "G", Դ: "D", Ե: "E", Զ: "Z", Է: "E", Ը: "Y", Թ: "T'",
  Ժ: "Zh", Ի: "I", Լ: "L", Խ: "Kh", Ծ: "Ts", Կ: "K", Հ: "H", Ձ: "Dz", Ղ: "Gh",
  Ճ: "Ch", Մ: "M", Յ: "Y", Ն: "N", Շ: "Sh", Ո: "Vo", Չ: "Ch'", Պ: "P", Ջ: "J",
  Ռ: "R", Ս: "S", Վ: "V", Տ: "T", Ր: "R", Ց: "Ts'", Ւ: "V", Փ: "P'", Ք: "K'",
  Օ: "O", Ֆ: "F",
  ա: "a", բ: "b", գ: "g", դ: "d", ե: "e", զ: "z", է: "e", ը: "y", թ: "t'",
  ժ: "zh", ի: "i", լ: "l", խ: "kh", ծ: "ts", կ: "k", հ: "h", ձ: "dz", ղ: "gh",
  ճ: "ch", մ: "m", յ: "y", ն: "n", շ: "sh", ո: "o", չ: "ch'", պ: "p", ջ: "j",
  ռ: "r", ս: "s", վ: "v", տ: "t", ր: "r", ց: "ts'", ւ: "v", փ: "p'", ք: "k'",
  օ: "o", ֆ: "f", և: "ev",
};

const KA_MAP: Record<string, string> = {
  ა: "a", ბ: "b", გ: "g", დ: "d", ე: "e", ვ: "v", ზ: "z", თ: "t", ი: "i",
  კ: "k'", ლ: "l", მ: "m", ნ: "n", ო: "o", პ: "p'", ჟ: "zh", რ: "r", ს: "s",
  ტ: "t'", უ: "u", ფ: "p", ქ: "k", ღ: "gh", ყ: "q'", შ: "sh", ჩ: "ch", ც: "ts",
  ძ: "dz", წ: "ts'", ჭ: "ch'", ხ: "kh", ჯ: "j", ჰ: "h",
};

const KO_LEADS = [
  "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss",
  "", "j", "jj", "ch", "k", "t", "p", "h",
];
const KO_VOWELS = [
  "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae",
  "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i",
];
const KO_TAILS = [
  "", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l",
  "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t",
];

function romanizeKorean(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const sIdx = code - 0xac00;
      const lead = Math.floor(sIdx / 588);
      const vowel = Math.floor((sIdx % 588) / 28);
      const tail = sIdx % 28;
      out += KO_LEADS[lead] + KO_VOWELS[vowel] + KO_TAILS[tail];
    } else {
      out += ch;
    }
  }
  return out;
}

const DEVA_VOWELS: Record<string, string> = {
  अ: "a", आ: "aa", इ: "i", ई: "ee", उ: "u", ऊ: "oo", ऋ: "ri",
  ए: "e", ऐ: "ai", ओ: "o", औ: "au",
};
const DEVA_CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "ng",
  च: "ch", छ: "chh", ज: "j", झ: "jh", ञ: "ny",
  ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n",
  त: "t", थ: "th", द: "d", ध: "dh", न: "n",
  प: "p", फ: "ph", ब: "b", भ: "bh", म: "m",
  य: "y", र: "r", ल: "l", व: "v", श: "sh", ष: "sh", स: "s", ह: "h",
  क़: "q", ख़: "kh", ग़: "gh", ज़: "z", ड़: "r", ढ़: "rh", फ़: "f",
};
const DEVA_MATRAS: Record<string, string> = {
  "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "ृ": "ri",
  "े": "e", "ै": "ai", "ो": "o", "ौ": "au",
};
const DEVA_SIGNS: Record<string, string> = {
  "ं": "n", "ँ": "n", "ः": "h", "़": "", "।": ".", "॥": ".",
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
  "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
};

function romanizeDevanagari(text: string): string {
  const chars = [...text];
  let out = "";
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch in DEVA_CONSONANTS) {
      const next = chars[i + 1];
      out += DEVA_CONSONANTS[ch];
      if (next === "्") {
        // Virama suppresses inherent vowel 'a'
        i += 1;
      } else if (next && next in DEVA_MATRAS) {
        out += DEVA_MATRAS[next];
        i += 1;
      } else if (next && next !== " " && next !== "@" && !/[.,?!;:"'()\-]/.test(next)) {
        out += "a";
      }
    } else if (ch in DEVA_VOWELS) {
      out += DEVA_VOWELS[ch];
    } else if (ch in DEVA_MATRAS) {
      out += DEVA_MATRAS[ch];
    } else if (ch in DEVA_SIGNS) {
      out += DEVA_SIGNS[ch];
    } else {
      out += ch;
    }
  }
  return out;
}

function mapChars(text: string, table: Record<string, string>): string {
  let out = "";
  for (const ch of text) {
    out += ch in table ? table[ch] : ch;
  }
  return out;
}

/**
 * Deterministic 1-to-1 offline transliteration for rule-based non-Latin scripts.
 * Preserves `@`, quotes (including leading `"`), punctuation, and line structure intact.
 */
export function transliterateLineLocal(text: string, langCode: string): string {
  if (!text) return "";
  switch (langCode) {
    case "ru":
      return mapChars(text, RU_MAP);
    case "uk":
      return mapChars(text, UK_MAP);
    case "bg":
      return mapChars(text, BG_MAP);
    case "mn":
      return mapChars(text, MN_MAP);
    case "el":
      return mapChars(text, EL_MAP);
    case "hy":
      return mapChars(text, HY_MAP);
    case "ka":
      return mapChars(text, KA_MAP);
    case "ko":
      return romanizeKorean(text);
    case "hi":
    case "ne":
      return romanizeDevanagari(text);
    default:
      return text;
  }
}

const PINYIN_BATCH_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          pinyin: { type: "string" },
        },
        required: ["id", "pinyin"],
      },
    },
  },
  required: ["items"],
};

export interface GeneratePinyinOptions {
  geminiClient?: GeminiPoolClient | null;
  includeAudio?: boolean;
  batchSize?: number;
  onProgress?: (percent: number, msg: string) => void;
  shouldStop?: () => boolean;
  signal?: AbortSignal;
}

export interface GeneratePinyinResult {
  pinyinByRow: Record<number, string>;
  audioPinyinByRow?: Record<number, string>;
  engine: "local_deterministic" | "gemini_batch" | "none";
  warning?: string;
}

async function runGeminiBatchRomanization(
  entries: Array<{ rowIndex: number; text: string }>,
  langName: string,
  langCode: string,
  geminiClient: GeminiPoolClient,
  batchSize = 40,
  onProgress?: (percent: number, msg: string) => void,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<Record<number, string>> {
  const out: Record<number, string> = {};
  if (entries.length === 0) return out;

  const systemInstruction = [
    `你是专业的${langName}（${langCode}）语音拉丁转写（拼音/Romanization）工具。`,
    "任务：将输入 JSON 数组中的每一条字幕逐条转为可读的拉丁字母拼音/音译（供后期视频剪辑人员对口型用）。",
    "铁律：",
    "1. 严格 1 对 1 对应每一条的 id，绝对不可合并、跳过或拆分任何条目（即使开头带直双引号 \" 也必须保持独立条目）。",
    "2. 保留原文中的 @ 断行符、标点符号和数字，不要翻译意思，只输出拉丁读音转写。",
    "3. 单条结果严禁包含换行符（\\n），纯文本输出。",
    "4. 仅返回严格符合 JSON Schema 的 JSON。",
  ].join("\n");

  const totalBatches = Math.ceil(entries.length / batchSize);
  for (let b = 0; b < totalBatches; b += 1) {
    if (shouldStop?.() || signal?.aborted) break;
    const slice = entries.slice(b * batchSize, (b + 1) * batchSize);
    diagLog.info("拼音转写", `Gemini 逐行转写第 ${b + 1}/${totalBatches} 批（${slice.length} 行）...`);
    onProgress?.(
      Math.round(((b + 1) / totalBatches) * 100),
      `Gemini 逐行拼音转写 (${b + 1}/${totalBatches} 批)...`,
    );

    const userPrompt = JSON.stringify(
      slice.map((e) => ({ id: e.rowIndex, text: e.text })),
    );

    let resp: { items?: Array<{ id: number; pinyin: string }> };
    try {
      resp = await geminiClient.generateStructuredJson<{
        items?: Array<{ id: number; pinyin: string }>;
      }>(
        {
          systemInstruction,
          userPrompt,
          jsonSchema: PINYIN_BATCH_SCHEMA,
          thinkingLevel: "low",
        },
        { signal },
      );
    } catch (err) {
      if (err instanceof GeminiAbortedError || signal?.aborted) break;
      throw err;
    }

    const respMap = new Map<number, string>();
    for (const item of resp.items ?? []) {
      if (typeof item.id === "number" && typeof item.pinyin === "string") {
        respMap.set(item.id, item.pinyin.replace(/[\r\n]+/g, " ").trim());
      }
    }
    for (const e of slice) {
      out[e.rowIndex] = respMap.get(e.rowIndex) ?? e.text;
    }
  }
  return out;
}

/**
 * Module 5 (Sub-feature 18): Generates 1-to-1 phonetic/romanization column for non-Latin scripts.
 * - Uses offline deterministic transliteration for Cyrillic/Greek/Korean/Devanagari/Armenian/Georgian.
 * - Uses Gemini structured JSON batch transliteration for Thai/Burmese/Khmer/Lao/Japanese/Arabic/Hebrew.
 * Completely immune to the web-tool straight-quote (`"`) row-merging bug.
 */
export async function generatePinyinColumn(
  analyzedRows: QaAnalyzedRow[],
  spec: LineBreakLanguageSpec,
  opts: GeneratePinyinOptions = {},
): Promise<GeneratePinyinResult> {
  const strategy = getPinyinStrategyForLang(spec.code);
  const nonEmptyEntries = analyzedRows
    .filter((ar) => !ar.isCompletelyEmpty && ar.target.trim().length > 0)
    .map((ar) => ({ rowIndex: ar.rowIndex, text: ar.target }));

  if (strategy === "none") {
    return {
      pinyinByRow: {},
      engine: "none",
      warning: `当前语种「${spec.name}」为拉丁字母语种，无需额外生成拼音列`,
    };
  }

  if (strategy === "local") {
    const pinyinByRow: Record<number, string> = {};
    for (const e of nonEmptyEntries) {
      pinyinByRow[e.rowIndex] = transliterateLineLocal(e.text, spec.code);
    }

    let audioPinyinByRow: Record<number, string> | undefined;
    if (opts.includeAudio) {
      const audioEntries = analyzedRows.filter((ar) => !ar.isCompletelyEmpty && ar.audio.trim().length > 0);
      if (audioEntries.length > 0) {
        audioPinyinByRow = {};
        for (const ar of audioEntries) {
          audioPinyinByRow[ar.rowIndex] = transliterateLineLocal(ar.audio, spec.code);
        }
      }
    }
    return {
      pinyinByRow,
      ...(audioPinyinByRow ? { audioPinyinByRow } : {}),
      engine: "local_deterministic",
    };
  }

  // Complex non-Latin scripts (th/my/km/lo/ja/ar/he) -> Gemini batch 1-to-1 transliteration
  if (!opts.geminiClient) {
    return {
      pinyinByRow: {},
      engine: "none",
      warning: `「${spec.name}」需要通过 Gemini 批量逐行转写拼音，请先在顶部配置 API 密钥池`,
    };
  }

  const pinyinByRow = await runGeminiBatchRomanization(
    nonEmptyEntries,
    spec.name,
    spec.code,
    opts.geminiClient,
    opts.batchSize ?? 40,
    opts.onProgress,
    opts.shouldStop,
    opts.signal,
  );

  let audioPinyinByRow: Record<number, string> | undefined;
  if (opts.includeAudio && !opts.shouldStop?.() && !opts.signal?.aborted) {
    const audioEntries = analyzedRows
      .filter((ar) => !ar.isCompletelyEmpty && ar.audio.trim().length > 0)
      .map((ar) => ({ rowIndex: ar.rowIndex, text: ar.audio }));
    if (audioEntries.length > 0) {
      audioPinyinByRow = await runGeminiBatchRomanization(
        audioEntries,
        spec.name,
        spec.code,
        opts.geminiClient,
        opts.batchSize ?? 40,
        opts.onProgress,
        opts.shouldStop,
        opts.signal,
      );
    }
  }

  return {
    pinyinByRow,
    ...(audioPinyinByRow ? { audioPinyinByRow } : {}),
    engine: "gemini_batch",
  };
}
