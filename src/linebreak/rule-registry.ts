import type {
  GlobalLineBreakRuleConfig,
  LineBreakLanguageSpec,
} from "./types";

const LB_CUSTOM_RULES_STORAGE_KEY = "script_lang_linebreak_rules_v1";

export const DEFAULT_GLOBAL_LINEBREAK_RULES: GlobalLineBreakRuleConfig = {
  minLineRatio: 0.32,
  maxLineRatio: 2.7,
  minShortScreenWarn: 15,
  globalCustomPrompt: "",
};

interface PersistedLineBreakRuleStore {
  /** Overrides to built-in language codes + newly added custom language specs */
  customSpecsByCode: Record<string, LineBreakLanguageSpec>;
  globalConfig: GlobalLineBreakRuleConfig;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeFontFamily(raw: unknown): string {
  return String(raw || "")
    .replace(/[^a-zA-Z0-9\s\-_.,\u4e00-\u9fff]/g, "")
    .trim()
    .slice(0, 64) || "Times New Roman";
}

function sanitizeCustomSpecsMap(raw: unknown): Record<string, LineBreakLanguageSpec> {
  const out: Record<string, LineBreakLanguageSpec> = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || cleanKey.length > 40 || FORBIDDEN_KEYS.has(cleanKey)) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const sp = val as Partial<LineBreakLanguageSpec>;
    const singleMax = Number.isFinite(Number(sp.singleMax)) ? Math.max(10, Math.min(120, Math.trunc(Number(sp.singleMax)))) : 46;
    const doubleMax = Number.isFinite(Number(sp.doubleMax)) ? Math.max(singleMax + 4, Math.min(200, Math.trunc(Number(sp.doubleMax)))) : 84;
    out[cleanKey] = {
      ...(sp as LineBreakLanguageSpec),
      code: cleanKey,
      name: String(sp.name || cleanKey).trim().slice(0, 64) || cleanKey,
      aliases: Array.isArray(sp.aliases) ? sp.aliases.map((a) => String(a || "").trim()).filter(Boolean).slice(0, 30) : [],
      mode: sp.mode === "ruler" ? "ruler" : "char",
      tier: sp.tier === 1 || sp.tier === 2 || sp.tier === 3 ? sp.tier : 2,
      fontFamily: sanitizeFontFamily(sp.fontFamily),
      fontSizePt: Number.isFinite(Number(sp.fontSizePt)) ? Math.max(8, Math.min(32, Number(sp.fontSizePt))) : 12,
      dir: sp.dir === "rtl" ? "rtl" : "ltr",
      singleMax,
      doubleMax,
      softNoBreakMax: Number.isFinite(Number(sp.softNoBreakMax)) ? Math.max(singleMax, Math.min(140, Math.trunc(Number(sp.softNoBreakMax)))) : singleMax + 4,
      earlySplitSentenceMin: Number.isFinite(Number(sp.earlySplitSentenceMin)) ? Math.max(20, Math.min(180, Math.trunc(Number(sp.earlySplitSentenceMin)))) : 73,
      compactSameScreenMax: Number.isFinite(Number(sp.compactSameScreenMax)) ? Math.max(doubleMax, Math.min(220, Math.trunc(Number(sp.compactSameScreenMax)))) : doubleMax + 8,
      sentenceEndChars:
        Array.isArray(sp.sentenceEndChars) && sp.sentenceEndChars.length > 0
          ? sp.sentenceEndChars.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 20)
          : [".", "?", "!", "…"],
    };
  }
  return out;
}

function sanitizeGlobalConfig(raw: unknown): GlobalLineBreakRuleConfig {
  const g = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<GlobalLineBreakRuleConfig>) : {};
  const minR = Number(g.minLineRatio ?? DEFAULT_GLOBAL_LINEBREAK_RULES.minLineRatio);
  const maxR = Number(g.maxLineRatio ?? DEFAULT_GLOBAL_LINEBREAK_RULES.maxLineRatio);
  const shortW = Number(g.minShortScreenWarn ?? DEFAULT_GLOBAL_LINEBREAK_RULES.minShortScreenWarn);
  return {
    minLineRatio: Number.isFinite(minR) && minR > 0.05 && minR <= 1 ? minR : DEFAULT_GLOBAL_LINEBREAK_RULES.minLineRatio,
    maxLineRatio: Number.isFinite(maxR) && maxR >= 1 && maxR < 10 ? maxR : DEFAULT_GLOBAL_LINEBREAK_RULES.maxLineRatio,
    minShortScreenWarn: Number.isFinite(shortW) && shortW >= 0 && shortW <= 45 ? shortW : DEFAULT_GLOBAL_LINEBREAK_RULES.minShortScreenWarn,
    globalCustomPrompt: typeof g.globalCustomPrompt === "string" ? g.globalCustomPrompt.trim().slice(0, 8000) : "",
  };
}

let cachedStore: PersistedLineBreakRuleStore | null = null;

function loadStore(): PersistedLineBreakRuleStore {
  if (cachedStore) return cachedStore;
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(LB_CUSTOM_RULES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedLineBreakRuleStore>;
        cachedStore = {
          customSpecsByCode: sanitizeCustomSpecsMap(parsed.customSpecsByCode),
          globalConfig: sanitizeGlobalConfig(parsed.globalConfig),
        };
        return cachedStore;
      }
    }
  } catch {
    // ignore storage errors
  }
  cachedStore = {
    customSpecsByCode: Object.create(null),
    globalConfig: { ...DEFAULT_GLOBAL_LINEBREAK_RULES },
  };
  return cachedStore;
}

function persistStore(): void {
  if (!cachedStore) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LB_CUSTOM_RULES_STORAGE_KEY, JSON.stringify(cachedStore));
    }
  } catch {
    // ignore quota errors
  }
}

export function getGlobalLineBreakRules(): GlobalLineBreakRuleConfig {
  return { ...loadStore().globalConfig };
}

export function saveGlobalLineBreakRules(next: Partial<GlobalLineBreakRuleConfig>): void {
  const st = loadStore();
  const minR = Number(next.minLineRatio ?? st.globalConfig.minLineRatio);
  const maxR = Number(next.maxLineRatio ?? st.globalConfig.maxLineRatio);
  const shortW = Number(next.minShortScreenWarn ?? st.globalConfig.minShortScreenWarn);

  st.globalConfig = {
    minLineRatio: Number.isFinite(minR) && minR > 0.05 && minR <= 1 ? minR : 0.33,
    maxLineRatio: Number.isFinite(maxR) && maxR >= 1 && maxR < 10 ? maxR : 2.7,
    minShortScreenWarn: Number.isFinite(shortW) && shortW >= 0 && shortW <= 45 ? shortW : 15,
    globalCustomPrompt: (next.globalCustomPrompt ?? st.globalConfig.globalCustomPrompt).trim(),
  };
  persistStore();
}

export function getCustomLineBreakSpecsMap(): Record<string, LineBreakLanguageSpec> {
  return loadStore().customSpecsByCode;
}

export function hasCustomOverrideForLang(code: string): boolean {
  return Boolean(loadStore().customSpecsByCode[code]);
}

export function upsertCustomLineBreakSpec(spec: LineBreakLanguageSpec): void {
  const st = loadStore();
  const cleanCode = spec.code.trim();
  if (!cleanCode || FORBIDDEN_KEYS.has(cleanCode)) return;
  st.customSpecsByCode[cleanCode] = {
    ...spec,
    code: cleanCode,
    name: spec.name.trim() || cleanCode,
    fontFamily: sanitizeFontFamily(spec.fontFamily),
    aliases: spec.aliases.map((a) => a.trim()).filter(Boolean),
    sentenceEndChars:
      spec.sentenceEndChars.length > 0 ? spec.sentenceEndChars : [".", "?", "!", "…"],
  };
  persistStore();
}

export function removeCustomOrResetLangSpec(code: string): void {
  if (!code || FORBIDDEN_KEYS.has(code)) return;
  const st = loadStore();
  delete st.customSpecsByCode[code];
  persistStore();
}

export function resetAllLineBreakCustomizations(): void {
  cachedStore = {
    customSpecsByCode: Object.create(null),
    globalConfig: { ...DEFAULT_GLOBAL_LINEBREAK_RULES },
  };
  persistStore();
}

export function exportLineBreakCustomizationsJson(): string {
  return JSON.stringify(loadStore(), null, 2);
}

export function importLineBreakCustomizationsJson(rawJson: string): {
  specCount: number;
} {
  const parsed = JSON.parse(rawJson) as Partial<PersistedLineBreakRuleStore>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("无效的断行规则配置文件格式");
  }
  const specs = sanitizeCustomSpecsMap(parsed.customSpecsByCode);
  cachedStore = {
    customSpecsByCode: specs,
    globalConfig: sanitizeGlobalConfig(parsed.globalConfig),
  };
  persistStore();
  return { specCount: Object.keys(specs).length };
}
