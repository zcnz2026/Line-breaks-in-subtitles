import { isGreenFillRgb } from "../linebreak/tokenizer";
import type { LineBreakLanguageSpec } from "../linebreak/types";
import { loadRegexOverrides, resolveQaRegexProfile } from "./regex-profiles";
import type { QaAnalyzedRow, QaIssue, QaOptions } from "./types";

// Fullwidth CJK punctuation leaked into Western/Cyrillic/Greek scripts
const FULLWIDTH_PUNCT_RE = /[，。；：！？（）【】、]/;
// Stray non-subtitle symbols documented in team regex guides
const ILLEGAL_SYMBOL_RE = /[©®™§¤°¬±×÷¶¦◊○●△▽◎◆◇■□★☆]/;
// Consecutive broken punctuation (excluding valid ellipsis ... / … and valid ?! / !? / ..? / ?..)
const MERGED_PUNCT_RE = /(?:,,|;;|::|,\.|\.,|;,|\.;|:,|\.:|(?<![.!?\u2026])\.\.(?![.\u2026]))/;
// Double hyphen "--" mistakenly used instead of dash
const DOUBLE_HYPHEN_RE = /--/;
// Tagalog words commonly starting with dropped apostrophe (e.g. 't, 'y, 'di, 'ko, 'pag, 'sang, 'yon, 'yan)
const TL_DROPPED_APOS_START_RE = /^(?:t|y|di|ko|pag|sang|yon|yan|to)\b/i;

function fixCurlyToStraightQuotes(text: string): string {
  return text
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'");
}

function fixFullwidthToAsciiPunct(text: string): string {
  return text
    .replace(/，/g, ",")
    .replace(/。/g, ".")
    .replace(/；/g, ";")
    .replace(/：/g, ":")
    .replace(/！/g, "!")
    .replace(/？/g, "?")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

export interface RegexRulesResult {
  issues: QaIssue[];
  skippedRulerLang: boolean;
}

/**
 * Module 4: Character-mode language punctuation & regex engine (3 sub-features):
 * 15. General punctuation, illegal chars, spacing before/after punct, merged punct, dash norm
 * 16. Script-specific quote override rules (per 各语种情况.csv)
 * 17. Language-specific special subtitle rules (Tagalog, Dutch, French, Greek, Swahili, Japanese)
 *
 * Explicitly skips `mode === "ruler"` languages per user decision.
 */
export function runRegexRules(
  analyzedRows: QaAnalyzedRow[],
  spec: LineBreakLanguageSpec,
  options: QaOptions,
): RegexRulesResult {
  const profile = resolveQaRegexProfile(spec);
  if (profile.deferredRulerLang) {
    return { issues: [], skippedRulerLang: true };
  }

  if (
    !options.checkLangPunctRegex &&
    !options.checkScriptQuoteOverrides &&
    !options.checkLangSpecialRules
  ) {
    return { issues: [], skippedRulerLang: false };
  }

  const overrides = loadRegexOverrides();
  const disabledSet = new Set(overrides.disabledRuleIdsByLang[spec.code] ?? []);

  // Pre-compile validated user custom regex rules once outside the row loop (prevents repeated compilation & caps pattern length)
  const compiledCustomRules: Array<{
    id: string;
    label: string;
    detail: string;
    severity: "error" | "warn";
    re: RegExp;
  }> = [];
  if (options.checkLangPunctRegex) {
    for (const cr of profile.customRules ?? []) {
      if (!cr.enabled || !cr.pattern || cr.pattern.length > 300) continue;
      const safeFlags = String(cr.flags ?? "u").replace(/[^gimsuy]/g, "") || "u";
      try {
        compiledCustomRules.push({
          id: cr.id,
          label: cr.label,
          detail: cr.detail,
          severity: cr.severity,
          re: new RegExp(cr.pattern, safeFlags),
        });
      } catch {
        // ignore malformed user regex
      }
    }
  }

  const issues: QaIssue[] = [];
  let seq = 0;
  const nextId = (prefix: string, rIdx: number) => `${prefix}_${rIdx}_${++seq}`;
  const isJa = spec.code === "ja";

  for (const ar of analyzedRows) {
    if (ar.isCompletelyEmpty) continue;
    const text = ar.target;
    const trimmed = text.trim();
    if (!trimmed) continue;

    const isGreenRow = ar.roleFlags.shouldBeGreen || isGreenFillRgb(ar.targetFillRgb);

    // --- Sub-feature 15: General punctuation, illegal chars, spacing & dash norms ---
    if (options.checkLangPunctRegex) {
      if (!isJa && FULLWIDTH_PUNCT_RE.test(trimmed) && !disabledSet.has("fullwidth_punct")) {
        const hit = trimmed.match(FULLWIDTH_PUNCT_RE)?.[0] ?? "";
        issues.push({
          id: nextId("rx_fw", ar.rowIndex),
          module: "regex",
          ruleId: "regex_illegal_char",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: `含中文全角标点「${hit}」`,
          detail: `字母型语种字幕中混入了全角标点「${hit}」，应改为半角标点`,
          originalText: text,
          suggestedText: fixFullwidthToAsciiPunct(text),
          fixKind: "replace_target_text",
          acceptedFix: true,
        });
      }

      if (ILLEGAL_SYMBOL_RE.test(trimmed) && !disabledSet.has("illegal_symbol")) {
        const hit = trimmed.match(ILLEGAL_SYMBOL_RE)?.[0] ?? "";
        issues.push({
          id: nextId("rx_sym", ar.rowIndex),
          module: "regex",
          ruleId: "regex_illegal_char",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: `含异常/非法符号「${hit}」`,
          detail: `检测到非字幕规范符号「${hit}」，请核对是否为误输入或乱码`,
          originalText: text,
        });
      }

      if (!isJa && MERGED_PUNCT_RE.test(trimmed) && !disabledSet.has("merged_punct")) {
        const hit = trimmed.match(MERGED_PUNCT_RE)?.[0] ?? "";
        issues.push({
          id: nextId("rx_seq", ar.rowIndex),
          module: "regex",
          ruleId: "regex_punct_sequence",
          severity: "error",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: `标点符号错误连用「${hit}」`,
          detail: `检测到连续冲突标点「${hit}」（如双逗号、逗句连用等），请核对删改`,
          originalText: text,
        });
      }

      // Space before punctuation
      if (!isJa && !disabledSet.has("space_before_punct")) {
        const spaceBeforeRe = profile.spaceBeforeDoublePunct
          ? /[ \t]+([.,)\]])/
          : /[ \t]+([.,;:?!)\]])/;
        const m = spaceBeforeRe.exec(trimmed);
        if (m) {
          issues.push({
            id: nextId("rx_spb", ar.rowIndex),
            module: "regex",
            ruleId: "regex_punct_spacing",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: `标点「${m[1]}」前有多余空格`,
            detail: `检测到「 ${m[1]}」，该语种此标点前不应留空格`,
            originalText: text,
            suggestedText: text.replace(new RegExp(`[ \\t]+(?=[${profile.spaceBeforeDoublePunct ? ".,)\\]" : ".,;:?!)\\]"}])`, "g"), ""),
            fixKind: "replace_target_text",
            acceptedFix: false,
          });
        }
      }

      // Missing space after comma/semicolon/question/exclamation followed immediately by a letter (ignoring @)
      if (!isJa && !disabledSet.has("missing_space_after_punct")) {
        const missAfterRe = /([,;?!])(\p{L})/u;
        const m = missAfterRe.exec(trimmed);
        if (m) {
          issues.push({
            id: nextId("rx_spa", ar.rowIndex),
            module: "regex",
            ruleId: "regex_punct_spacing",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: `标点「${m[1]}」后疑似缺少空格`,
            detail: `检测到「${m[1]}${m[2]}」紧连，常规标点后接单词应留空格`,
            originalText: text,
          });
        }
      }

      // Dash norms
      if (!isJa && !disabledSet.has("dash_norm")) {
        if (DOUBLE_HYPHEN_RE.test(trimmed)) {
          const targetDash =
            profile.dashStyle === "en_spaced"
              ? " – "
              : profile.dashStyle === "em_spaced"
                ? " — "
                : "—";
          issues.push({
            id: nextId("rx_dhyp", ar.rowIndex),
            module: "regex",
            ruleId: "regex_dash_norm",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "误用双连字符「--」代替破折号",
            detail: `检测到「--」，${spec.name}应使用规范破折号「${targetDash.trim()}」`,
            originalText: text,
            suggestedText: text.replace(/\s*--\s*/g, targetDash),
            fixKind: "replace_target_text",
            acceptedFix: false,
          });
        } else if (profile.dashStyle === "em_no_space" && (/[ \t]—|—[ \t]/.test(trimmed) || /[ \t][–-][ \t]/.test(trimmed))) {
          issues.push({
            id: nextId("rx_dem", ar.rowIndex),
            module: "regex",
            ruleId: "regex_dash_norm",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "破折号样式或两侧空格不符规范",
            detail: `${spec.name}规范使用长破折号「—」且两侧不留空格`,
            originalText: text,
          });
        } else if (profile.dashStyle === "em_spaced" && (/(?:[^\s]—|—[^\s])/.test(trimmed) || /[ \t][–-][ \t]/.test(trimmed))) {
          // Allow leading speaker dash "- " at start of line
          if (!/^-\s/.test(trimmed)) {
            issues.push({
              id: nextId("rx_dems", ar.rowIndex),
              module: "regex",
              ruleId: "regex_dash_norm",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "破折号不符规范（应为两侧带空格的 —）",
              detail: `${spec.name}规范使用长破折号「 — 」且两端留空格`,
              originalText: text,
            });
          }
        } else if (profile.dashStyle === "en_spaced" && /—/.test(trimmed)) {
          issues.push({
            id: nextId("rx_den", ar.rowIndex),
            module: "regex",
            ruleId: "regex_dash_norm",
            severity: "warn",
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: "破折号误用长破折号「—」（应为 –）",
            detail: `${spec.name}规范使用短破折号「 – 」且两侧留空格`,
            originalText: text,
          });
        }
      }

      // User-defined custom regex rules for this language (pre-compiled safely outside row loop)
      for (const cr of compiledCustomRules) {
        cr.re.lastIndex = 0;
        if (cr.re.test(trimmed)) {
          issues.push({
            id: nextId(`rx_custom_${cr.id}`, ar.rowIndex),
            module: "regex",
            ruleId: "regex_lang_special",
            severity: cr.severity,
            rowIndex: ar.rowIndex,
            excelRowNumber: ar.excelRowNumber,
            smartLineId: ar.smartLineId,
            title: cr.label,
            detail: cr.detail,
            originalText: text,
          });
        }
      }
    }

    // --- Sub-feature 16: Script-specific quote override rules (per 各语种情况.csv) ---
    if (options.checkScriptQuoteOverrides && !disabledSet.has("script_quotes")) {
      if (profile.scriptQuotes === "straight" && /[“”„‟‘’‚‛«»]/.test(trimmed)) {
        const hit = trimmed.match(/[“”„‟‘’‚‛«»]/)?.[0] ?? "";
        const fixed = fixCurlyToStraightQuotes(text);
        issues.push({
          id: nextId("rx_qt_str", ar.rowIndex),
          module: "regex",
          ruleId: "regex_quote_override",
          severity: "warn",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: `剧本引号应为竖形引号（检测到「${hit}」）`,
          detail: `据《各语种情况》，${spec.name}字幕稿双引号、单引号、撇号均统一使用竖形 " 和 '`,
          originalText: text,
          ...(fixed !== text
            ? { suggestedText: fixed, fixKind: "replace_target_text" as const, acceptedFix: false }
            : {}),
        });
      } else if (
        (profile.scriptQuotes === "french_guillemet" || profile.scriptQuotes === "uk_guillemet") &&
        /[‘’‚‛]/.test(trimmed)
      ) {
        issues.push({
          id: nextId("rx_qt_sgl", ar.rowIndex),
          module: "regex",
          ruleId: "regex_quote_override",
          severity: "warn",
          rowIndex: ar.rowIndex,
          excelRowNumber: ar.excelRowNumber,
          smartLineId: ar.smartLineId,
          title: "单引号/省音撇号应为竖形 '",
          detail: `据《各语种情况》，${spec.name}剧本双引号保持 «»，单引号和撇号应使用竖形 '`,
          originalText: text,
          suggestedText: text.replace(/[‘’‚‛]/g, "'"),
          fixKind: "replace_target_text",
          acceptedFix: false,
        });
      }
    }

    // --- Sub-feature 17: Language-specific special subtitle rules ---
    if (options.checkLangSpecialRules && !isGreenRow) {
      for (const tag of profile.specialRuleTags) {
        if (disabledSet.has(tag)) continue;

        if (tag === "tl_leading_apostrophe") {
          // Tagalog: single leading ' gets swallowed by Google Sheets; also flag likely dropped leading apostrophe
          if (TL_DROPPED_APOS_START_RE.test(trimmed)) {
            issues.push({
              id: nextId("rx_tl_apos", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "菲语屏首疑似缺失省音撇号 '",
              detail: "Google 表格首字符放单个撇号 ' 会被自动隐藏，请核对本屏开头缩略词是否被吞掉了省音撇号",
              originalText: text,
            });
          }
        } else if (tag === "nl_dialogue_ellipsis") {
          // Dutch: non-quoted dialogue ending in comma/semicolon should use ellipsis …
          const isQuotedGodOrHymn =
            ar.targetBold ||
            /话在肉身显现|神话|圣经|诗歌|讲道/i.test(ar.effectiveFilter) ||
            ar.roleFlags.isSubtitleAttr;
          if (!isQuotedGodOrHymn && /[,;]$/.test(trimmed)) {
            issues.push({
              id: nextId("rx_nl_ell", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "荷兰语台词屏尾逗/分号需改省略号 …",
              detail: "据《各语种情况》，荷兰语除神话/圣经/诗歌/讲道引用外，台词以逗号或分号结尾的需改为紧贴单词的省略号「…」",
              originalText: text,
              suggestedText: text.replace(/[,;](\s*)$/, "…$1"),
              fixKind: "replace_target_text",
              acceptedFix: false,
            });
          }
        } else if (tag === "nl_apostrophe_cap") {
          // Dutch: sentence starting with 's / 't / 'k -> keep 's lowercase and capitalize 2nd word
          const m = /^(['’][stk])[ \t]+([a-z])/.exec(trimmed);
          if (m) {
            issues.push({
              id: nextId("rx_nl_cap", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: `荷兰语「${m[1]}」后首个完整单词需首字母大写`,
              detail: `据《各语种情况》，句首以 ${m[1]} 开头时其本身保持小写，紧随的第一个完整词首字母必须大写`,
              originalText: text,
            });
          }
        } else if (tag === "fr_double_punct_space") {
          // French: ; : ? ! should be preceded by a space (excluding URLs/timecodes)
          if (/[a-zA-ZÀ-ÿ][;:?!](?!\/)/.test(trimmed)) {
            issues.push({
              id: nextId("rx_fr_sp", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "法语双标点 (; : ? !) 前疑似缺少空格",
              detail: "法语规范中分号、冒号、问号、感叹号前通常应保留空格",
              originalText: text,
            });
          }
        } else if (tag === "el_question_semicolon") {
          if (/\?/.test(trimmed)) {
            issues.push({
              id: nextId("rx_el_q", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "error",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "希腊语误用英文问号「?」",
              detail: "希腊语问号应使用分号「;」，不应出现英文问号「?」",
              originalText: text,
              suggestedText: text.replace(/\?/g, ";"),
              fixKind: "replace_target_text",
              acceptedFix: false,
            });
          }
        } else if (tag === "sw_bible_hyphen") {
          if (/\d\s*[–—]\s*\d/.test(trimmed)) {
            issues.push({
              id: nextId("rx_sw_hy", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "斯瓦希里语数字/章节误用连接号",
              detail: "据《各语种情况》，斯瓦希里语圣经章节使用连字符「-」而非连接号「–」",
              originalText: text,
              suggestedText: text.replace(/(\d)\s*[–—]\s*(\d)/g, "$1-$2"),
              fixKind: "replace_target_text",
              acceptedFix: false,
            });
          }
        } else if (tag === "ja_trailing_punct") {
          if (/[。、，,]$/.test(trimmed) || /[。、，,]@/.test(trimmed)) {
            issues.push({
              id: nextId("rx_ja_end", ar.rowIndex),
              module: "regex",
              ruleId: "regex_lang_special",
              severity: "warn",
              rowIndex: ar.rowIndex,
              excelRowNumber: ar.excelRowNumber,
              smartLineId: ar.smartLineId,
              title: "日语行尾/屏尾残留句号或逗号",
              detail: "日语字幕末尾与 @ 前一般去掉句号、逗号，仅保留 ？！…",
              originalText: text,
              suggestedText: text.replace(/[。、，,]+@/g, "@").replace(/[。、，,]+$/, ""),
              fixKind: "replace_target_text",
              acceptedFix: false,
            });
          }
        }
      }
    }
  }

  return { issues, skippedRulerLang: false };
}
