import type { LineBreakLanguageSpec } from "../linebreak/types";

export type ScriptQuoteStyle =
  | "straight"
  | "french_guillemet"
  | "uk_guillemet"
  | "guillemet"
  | "low_high"
  | "curly"
  | "japanese"
  | "any";

export type DashStyle = "em_no_space" | "em_spaced" | "en_spaced" | "any";

export interface CustomRegexRuleItem {
  id: string;
  label: string;
  pattern: string;
  flags?: string;
  severity: "error" | "warn";
  detail: string;
  enabled: boolean;
}

export interface QaLangRegexProfile {
  code: string;
  name: string;
  /** True for ruler-mode non-Latin scripts explicitly deferred in Phase 3 */
  deferredRulerLang: boolean;
  /** Script-specific quote standard (takes precedence over book punctuation docs per 各语种情况.csv) */
  scriptQuotes: ScriptQuoteStyle;
  dashStyle: DashStyle;
  /** Whether language allows spaces before ; : ? ! (e.g. French) */
  spaceBeforeDoublePunct: boolean;
  /** Whether all nouns are capitalized (e.g. German) */
  allNounsCapitalized: boolean;
  /** Language-specific special rule identifiers */
  specialRuleTags: Array<
    | "tl_leading_apostrophe"
    | "nl_dialogue_ellipsis"
    | "nl_apostrophe_cap"
    | "fr_double_punct_space"
    | "sw_bible_hyphen"
    | "ja_trailing_punct"
    | "el_question_semicolon"
  >;
  notes: string;
  customRules?: CustomRegexRuleItem[];
}

const REGEX_OVERRIDE_STORAGE_KEY = "subtitle_qa_regex_overrides_v1";

function charProfile(
  code: string,
  name: string,
  opts: Partial<QaLangRegexProfile> = {},
): QaLangRegexProfile {
  return {
    code,
    name,
    deferredRulerLang: false,
    scriptQuotes: "any",
    dashStyle: "any",
    spaceBeforeDoublePunct: false,
    allNounsCapitalized: false,
    specialRuleTags: [],
    notes: "",
    ...opts,
  };
}

/**
 * Structured punctuation & regex profiles for all character-mode (`mode === "char"`) languages,
 * aligned with `docs/字幕断行规范/字幕稿制作说明文档 - 各语种情况.csv` and language `.docx` docs.
 * Ruler-mode languages (`mode === "ruler"`) are explicitly deferred per product decision.
 */
export const BUILTIN_QA_REGEX_PROFILES: Record<string, QaLangRegexProfile> = {
  // Tier 1 char-mode languages
  en: charProfile("en", "英文", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "剧本双引号/单引号/撇号统一用竖形 \" '；破折号 — 两侧不空格",
  }),
  it: charProfile("it", "意大利语", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "剧本双引号/单引号/撇号统一用竖形 \" '",
  }),
  pt: charProfile("pt", "葡语", {
    scriptQuotes: "straight",
    dashStyle: "em_spaced",
    notes: "剧本双引号/单引号/撇号统一用竖形 \" '；破折号 — 前后留空格",
  }),
  es: charProfile("es", "美西语", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "剧本双引号/单引号/撇号统一用竖形 \" '；保留句首 ¿ ¡",
  }),
  fr: charProfile("fr", "法语", {
    scriptQuotes: "french_guillemet",
    dashStyle: "em_spaced",
    spaceBeforeDoublePunct: true,
    specialRuleTags: ["fr_double_punct_space"],
    notes: "双引号用 « »，单引号与省音撇号用竖形 '；; : ? ! 前后需注意法语空格规范",
  }),
  id: charProfile("id", "印尼语", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "剧本/视频字幕用竖直引号 \" '；破折号 — 前后无空格",
  }),
  el: charProfile("el", "希腊语", {
    scriptQuotes: "guillemet",
    dashStyle: "en_spaced",
    specialRuleTags: ["el_question_semicolon"],
    notes: "希腊语问号为分号「;」，不可混用英文问号 ?",
  }),
  ru: charProfile("ru", "俄语", {
    scriptQuotes: "guillemet",
    dashStyle: "em_spaced",
    notes: "双引号 «»，破折号 — 两端有空格（错误破折号 – - ― − 需改 —）",
  }),

  // Tier 2 char-mode languages
  de: charProfile("de", "德语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    allNounsCapitalized: true,
    notes: "德语所有名词首字母大写（豁免大小写误报）；双引号 „“",
  }),
  pl: charProfile("pl", "波兰语", {
    scriptQuotes: "low_high",
    dashStyle: "em_spaced",
    notes: "双引号 „”，破折号前后空格",
  }),
  bg: charProfile("bg", "保加利亚语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "保加利亚语双引号 „“，破折号 – 两侧空格",
  }),
  vi: charProfile("vi", "越南语", {
    scriptQuotes: "curly",
    dashStyle: "em_spaced",
    notes: "检查破折号误用为连字符；句号在引号外",
  }),
  tl: charProfile("tl", "菲律宾语", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    specialRuleTags: ["tl_leading_apostrophe"],
    notes: "双/单/撇号用竖形 \" '；破折号 — 两边不空格；需排查屏首省音撇号 ' 防表格吞掉",
  }),
  hu: charProfile("hu", "马扎尔语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „”，短破折号 – 两侧空格",
  }),
  sk: charProfile("sk", "斯洛伐克语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „“，短破折号 – 两侧空格",
  }),
  ro: charProfile("ro", "罗马尼亚语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „”，短破折号 – 两侧空格（破折号后可接逗号）",
  }),
  sr: charProfile("sr", "塞尔维亚语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „”",
  }),
  uk: charProfile("uk", "乌克兰语", {
    scriptQuotes: "uk_guillemet",
    dashStyle: "en_spaced",
    notes: "双引号用 «»，单引号和撇号用竖形 '；破折号 – 前后空格（非长破折号 —）",
  }),
  hr: charProfile("hr", "克罗地亚语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „”，感叹号/问号+引号后不加句点",
  }),
  nl: charProfile("nl", "荷兰语", {
    scriptQuotes: "curly",
    dashStyle: "en_spaced",
    specialRuleTags: ["nl_dialogue_ellipsis", "nl_apostrophe_cap"],
    notes: "非引用台词尾无标点/逗号/分号改省略号…；句首 's/'t/'k 保持小写且第二个词首字母大写",
  }),
  sw: charProfile("sw", "斯瓦希里语", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    specialRuleTags: ["sw_bible_hyphen"],
    notes: "使用竖形引号；圣经章节用连字符 - 不用连接号 –",
  }),
  lt: charProfile("lt", "立陶宛语", {
    scriptQuotes: "low_high",
    dashStyle: "en_spaced",
    notes: "双引号 „“，单引号 ‚‘，破折号 – 两侧留空格",
  }),
  ht: charProfile("ht", "克里奥尔语", {
    scriptQuotes: "french_guillemet",
    dashStyle: "em_spaced",
    notes: "一级双引号 « » 内侧留空格，二级 “ ”，三级 ‘ ’",
  }),
  hmn: charProfile("hmn", "苗语（常规稿）", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "双引号、单引号、撇号使用竖形 \" '",
  }),
  "hmn-report": charProfile("hmn-report", "苗语（50/100宽幅）", {
    scriptQuotes: "straight",
    dashStyle: "em_no_space",
    notes: "迫害报道宽幅稿：双引号、单引号、撇号使用竖形 \" '",
  }),
  ja: charProfile("ja", "日语", {
    scriptQuotes: "japanese",
    dashStyle: "any",
    specialRuleTags: ["ja_trailing_punct"],
    notes: "末尾去掉句号/逗号，保留 ？！…「」『』（）",
  }),
  he: charProfile("he", "希伯来语", {
    scriptQuotes: "straight",
    dashStyle: "any",
    notes: "右向左排版，使用竖形引号",
  }),
};

export interface PersistedRegexOverrides {
  disabledRuleIdsByLang: Record<string, string[]>;
  customRulesByLang: Record<string, CustomRegexRuleItem[]>;
}

export function loadRegexOverrides(): PersistedRegexOverrides {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(REGEX_OVERRIDE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedRegexOverrides>;
        return {
          disabledRuleIdsByLang: parsed.disabledRuleIdsByLang ?? {},
          customRulesByLang: parsed.customRulesByLang ?? {},
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { disabledRuleIdsByLang: {}, customRulesByLang: {} };
}

export function saveRegexOverrides(next: PersistedRegexOverrides): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(REGEX_OVERRIDE_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage errors
  }
}

export function resolveQaRegexProfile(spec: LineBreakLanguageSpec): QaLangRegexProfile {
  if (spec.mode === "ruler") {
    return {
      code: spec.code,
      name: spec.name,
      deferredRulerLang: true,
      scriptQuotes: "any",
      dashStyle: "any",
      spaceBeforeDoublePunct: false,
      allNounsCapitalized: false,
      specialRuleTags: [],
      notes: "尺子型复杂语系（mode=ruler），按产品规划暂跳过标点正则库检查",
    };
  }
  const base =
    BUILTIN_QA_REGEX_PROFILES[spec.code] ??
    charProfile(spec.code, spec.name, { notes: "通用字母型语种标点与非法字符规范" });
  const overrides = loadRegexOverrides();
  const customRules = overrides.customRulesByLang[spec.code] ?? [];
  return { ...base, customRules };
}
