import { getCustomLineBreakSpecsMap } from "./rule-registry";
import type { LineBreakLanguageSpec } from "./types";

const STD_SENTENCE_ENDS = [".", "?", "!", "…"];

function charSpec(
  code: string,
  name: string,
  aliases: string[],
  tier: 1 | 2 | 3,
  opts?: Partial<LineBreakLanguageSpec>,
): LineBreakLanguageSpec {
  return {
    code,
    name,
    aliases,
    mode: "char",
    tier,
    fontFamily: "Times New Roman",
    fontSizePt: 12,
    dir: "ltr",
    singleMax: 46,
    doubleMax: 84,
    softNoBreakMax: 49,
    earlySplitSentenceMin: 72,
    compactSameScreenMax: 91,
    sentenceEndChars: STD_SENTENCE_ENDS,
    ...opts,
  };
}

function rulerSpec(
  code: string,
  name: string,
  aliases: string[],
  tier: 1 | 2 | 3,
  rulerText: string,
  opts?: Partial<LineBreakLanguageSpec>,
): LineBreakLanguageSpec {
  return {
    code,
    name,
    aliases,
    mode: "ruler",
    tier,
    fontFamily: "Arial",
    fontSizePt: 12,
    dir: "ltr",
    singleMax: 46,
    doubleMax: 84,
    softNoBreakMax: 49,
    earlySplitSentenceMin: 72,
    compactSameScreenMax: 91,
    rulerText,
    sentenceEndChars: STD_SENTENCE_ENDS,
    ...opts,
  };
}

/**
 * Complete 37-language line-breaking specifications synced from《字幕稿制作说明文档 - 各语种情况 / 2字幕检查流程》
 * and language punctuation guides.
 */
export const LINEBREAK_LANGUAGE_SPECS: LineBreakLanguageSpec[] = [
  // Tier 1: Core priority character-count languages (Italian benchmark + Spanish/French urgent + highlighted blue)
  charSpec("it", "意大利语", ["意语", "意大利", "italian", "it"], 1, {
    notes: "核心标杆语种：单行 ≤46，同屏双行最多 84；47-49 无标点且破专名时可免断，>84 必须分屏",
    customPromptRule:
      "严禁拆散专名 Chiesa di Dio Onnipotente 及紧邻的名词+修饰形容词（如 testimonianza esperienziale、volto illuminato）；严禁将介词/冠词/系动词（a, ad, di, da, in, con, per, è, ha, ho, sono, né）留在行尾或屏尾。",
  }),
  charSpec("es", "美西语", ["西语", "西班牙语", "拉美西语", "欧西语", "西班牙", "美西", "spanish", "es"], 1, {
    sentenceEndChars: [".", "?", "!", "…"],
    earlySplitSentenceMin: 74,
    notes: "重点紧缺断行语种：单行 ≤46，双行最多 84（保留句首 ¿ ¡ 与词组完整，竖形引号 \" '）",
    customPromptRule:
      "严禁拆散专名 Iglesia de Dios Todopoderoso 及相邻大写机构名（如 Departamento Provincial、Seguridad Pública）；严禁割裂前置定语/数词/序数词与中心名词（如 las diversas condiciones、segundo piso、volumen 1、180 yuanes）及名词+后置形容词；严禁将附着代词/介词/冠词/裸连词（me, te, se, le, les, lo, la, de, del, a, al, en, por, para, con, sin, que，引号书名前的 volumen uno de@\"...\" 除外）或带插入语逗号的连词/系动词（y, / pero, / cuando, / es,）留在行尾或屏尾；在不拆散最小词组的前提下兼顾上下行视觉匀称（句首短状语/短主谓 ≤14 字时向后延伸到次级意群切分，避免 10@40 悬殊比例）。",
  }),
  charSpec("fr", "法语", ["法文", "法国", "french", "fr"], 1, {
    notes: "重点紧缺断行语种：单行 ≤46，双行最多 84（注意法语双标点 ; : ? ! 前后空格与书名号 « » 不拆开）",
  }),
  charSpec("id", "印尼语", ["印度尼西亚语", "印尼", "indonesian", "id"], 1, {
    notes: "单行 ≤46，双行最多 84；连字符重叠词（如 benar-benar）与词缀（-Mu/-Ku/-Nya）严禁在连字符处拆开",
    customPromptRule:
      "严禁拆散专名 Gereja Tuhan Yang Mahakuasa、Tuhan Yang Mahakuasa、rumah Tuhan 及动词搭配（如 nyanyikan bersama、sungguh merupakan）；严禁在泛指核心词与关系词 yang 之间断开（如 orang yang...、didikan yang... 必须同行）；同屏双行遇到句首短时间词（Saat itu, / Hari ini, / Akibatnya,）须向后吸纳主谓均衡切分，47-48 字符若无法匀称切分则保持单行不断。",
  }),
  charSpec("el", "希腊语", ["希语", "希腊", "greek", "el"], 1, {
    sentenceEndChars: [".", ";", "!", "…", "?"],
    notes: "希腊语问号为分号「;」，单破折号/双破折号从空格处断行并与后半句保持连贯",
  }),
  charSpec("ru", "俄语", ["俄文", "俄罗斯", "russian", "ru"], 1),
  charSpec("pt", "葡语", ["葡萄牙语", "巴葡", "欧葡", "葡文", "葡萄牙", "portuguese", "pt"], 1, {
    customPromptRule:
      "严禁拆散专名 Igreja de Deus Todo-Poderoso、Deus Todo-Poderoso、PC Chinês；总长 >84 字符且含逗号或并列分句时一律拆成 2 屏，70-82 字符紧凑单句优先保 1 屏双行（单行保词组可弹性至 49）；句首短状语/短主句（Certa manhã, / A partir de então, / Um homem disse）在同屏双行中须向后吸纳主语或从句助动词均衡断行。",
  }),
  charSpec("en", "英文", ["英语", "english", "en"], 1, {
    singleMax: 51,
    doubleMax: 84,
    softNoBreakMax: 53,
    earlySplitSentenceMin: 74,
    compactSameScreenMax: 96,
    notes: "英文单行上限 51 字符，双行常规 84（单句紧凑且 @前≤51、@后≤51 时可保同屏至 96）",
  }),

  // Tier 2: Other standard character-count languages
  charSpec("de", "德语", ["德文", "德国", "german", "de"], 2, {
    notes: "单行 ≤46，双行最多 84；缩写词与数字+名词保持同一行",
    customPromptRule:
      "德语单屏总字符数严禁超过 84（>84 且含逗号从句如 , dass / , als / , um / , wer 时必须拆为 2 屏；≤80 的完整单句保 1 屏双行）；拆 2 屏时将前置状语从句单列第 1 屏，倒装主句谓语（如 wagte sie es,）归入第 2 屏主干；严禁拆开序数日期（如 10. Oktober）与专名（Kirche des Allmächtigen Gottes、Kommunistische Partei）。",
  }),
  charSpec("pl", "波兰语", ["波语", "波兰", "polish", "pl"], 2, {
    customPromptRule:
      "严禁将连词（i, a, że, żeby, by）或单字母介词（w, z, o, u）留在行尾；主句极短时（如 Grozili, że... / Wiedziałem, że... / Powiedziałem im, że...）切勿在 że 前一刀切造成前后字数悬殊，应把 że 及从句前半吸纳进上行再均衡切开；总长 >84 含逗号分句时必须拆成 2 屏。",
  }),
  charSpec("bg", "保加利亚语", ["保加利亚", "保加", "保语", "bulgarian", "bg"], 2, {
    customPromptRule:
      "保加利亚语后置短物主代词（ми, ти, му, си, ни, ви, им）必须紧跟前接名词（如 съпругата ми@、дома си@、отговорностите си@），副动词后的反身词 се/си 必须紧跟副动词（страхувайки се@），严禁把它们拆到下一行开头；有逗号/破折号优先在标点后断（破折号 — 留上行尾），《节目标题》尽量完整置于同一屏。",
  }),
  charSpec("vi", "越南语", ["越语", "越南", "vietnamese", "vi"], 2, {
    notes: "单行 ≤46，双行最多 84；注意英文转译破折号处断行的规范",
  }),
  charSpec("tl", "菲律宾语", ["菲语", "菲律宾", "他加禄语", "tagalog", "filipino", "tl"], 2, {
    notes: "单行 ≤46，双行最多 84；注意保留词首省音撇号 '",
  }),
  charSpec("hu", "马扎尔语", ["马扎尔", "匈牙利语", "匈牙利", "hungarian", "hu"], 2, {
    customPromptRule:
      "马扎尔语后置词（miatt, nélkül, nélküle, alatt, előtt, után, szerint, számára, iránt 等）与否定/情态句中后置的动词前缀（如 nem ismerhetik meg@、nem szabadulhatnak meg@、problémát vett észre@）必须紧跟前词，严禁拆到下一行或下一屏开头；严禁拆散 Mindenható Isten Egyháza；同屏双行避免句首单字后早断造成长短悬殊。",
  }),
  charSpec("sk", "斯洛伐克语", ["斯洛伐克", "斯语", "slovak", "sk"], 2),
  charSpec("ro", "罗马尼亚语", ["罗语", "罗马尼亚", "romanian", "ro"], 2),
  charSpec("sr", "塞尔维亚语", ["塞尔语", "塞尔维亚", "塞语", "serbian", "sr"], 2, {
    customPromptRule:
      "塞尔维亚语序数日期与年份带点号（如 Dana 10. decembra 2025. godine、u septembru 2021. godine），绝对不是句末句号，严禁在 2025. 与 godine 之间拆行或拆屏！第二位置附着助动词/代词（je, sam, smo, su, se, bi, mi...）必须紧跟左侧词组（如 osuđena je@、ćerka je@、supruga i ja smo@），严禁放到下一行行首，也严禁拆开 kako bi；句中间隔破折号 – 保留在上行/上屏末尾。",
  }),
  charSpec("uk", "乌克兰语", ["乌克兰", "乌语", "ukrainian", "uk"], 2, {
    fontFamily: "Arial",
    notes: "Arial 字体，单行 ≤46，双行最多 84；双引号 «»，破折号/连字符放行尾",
  }),
  charSpec("hr", "克罗地亚语", ["克罗地亚", "克罗", "克语", "croatian", "hr"], 2),
  charSpec("nl", "荷兰语", ["荷兰", "荷语", "dutch", "nl"], 2, {
    notes: "单行 ≤46，双行最多 84；注意句首省音词 's / 't / 'k 与台词句尾省略号规范",
    customPromptRule:
      "严禁拆散专名 De Kerk van Almachtige God、Almachtige God、系表短语 gerust zijn，严禁将句末可分动词小词（如 belde ... me op / wees ... me er meteen op）孤立拆到下一行；同屏双行严禁在极短主句后早断（如 Ik dank God@dat... 11@36）或句尾只留短助动词（...@is vervuld 37@11 / ...@kunnen zien 46@12），应将从句引导词 dat 纳入上行或在长名词定语中间均衡切分。",
  }),
  charSpec("sw", "斯瓦希里语", ["斯瓦希里", "斯瓦西里", "swahili", "sw"], 2),
  charSpec("lt", "立陶宛语", ["立陶宛", "立语", "lithuanian", "lt"], 2, {
    fontFamily: "Times New Roman",
    singleMax: 46,
    doubleMax: 84,
    notes: "Times New Roman 12号，不用拼音；单行 46 字符，双行最多 84；双引号「„ “」、单引号「‚ ‘」，破折号「 – 」两侧留空格",
    customPromptRule:
      "立陶宛语双引号为「„...“」、单引号为「‚...‘」（“与‘为右闭引号），句中解释性短破折号「 – 」及删节号「[...]」两侧留空格（严禁拆散 [...]）；严禁将前置介词（į, iš, su, be, nuo, iki, po, prie, už, ant, per, pro, apie, pas, tarp, prieš, dėl, pagal）、否定词（ne, nė, nei）或连词（ir, bet, o, ar, arba, kad, jog）留在行尾，优先在逗号、分号、破折号「 – 」或从句连词（kad, jog, nes, kai, kur, kuris, tačiau, todėl）前断行。",
  }),
  charSpec("ht", "克里奥尔语", ["克里奥尔", "海地克里奥尔语", "海地语", "creole", "kreyol", "ht"], 2, {
    fontFamily: "Times New Roman",
    singleMax: 46,
    doubleMax: 84,
    notes: "Times New Roman 12号，不用拼音；单行 46 字符，双行最多 84；一级双引号「«   »」内侧留空格，二级「“ ”」，三级「‘ ’」",
    customPromptRule:
      "克里奥尔语一级双引号「« ... »」内侧带空格（严禁把开引号 « 留在行尾或把闭引号 » 孤立在行首），二级引号为「“ ”」、三级为「‘ ’」，删节号为「[…]」；严禁把后置定冠词/复数词（la, lan, a, an, nan, yo，如 chemen an / verite a / moun yo）与前接名词拆开而放到下一行行首；严禁把动词前时态/否定标记及缩略代词（m, w, l, n, y, t, pa, ap, te, ta, pral, fèk，如 M ap / pa t / t ap）留在行尾。",
  }),
  charSpec("hmn", "苗语（常规稿）", ["苗语", "苗文", "hmong", "hmn"], 2, {
    singleMax: 46,
    doubleMax: 90,
    softNoBreakMax: 49,
    earlySplitSentenceMin: 78,
    compactSameScreenMax: 91,
    customPromptRule:
      "神名 Vajtswv Tus Uas Muaj Hwj Chim Loj Kawg Nkaus 尽量不拆分；迫不得已放不下时仅允许按 Vajtswv Tus Uas Muaj Hwj Chim@Loj Kawg Nkaus 或 Vajtswv Tus Uas@Muaj Hwj Chim Loj Kawg Nkaus 切分。",
    notes: "正常稿单行 46，双行最多 90；神名尽量不拆分",
  }),
  charSpec("hmn-report", "苗语（50/100宽幅）", ["苗语宽幅", "苗语50", "苗语迫害报道"], 2, {
    singleMax: 50,
    doubleMax: 100,
    softNoBreakMax: 53,
    earlySplitSentenceMin: 86,
    compactSameScreenMax: 100,
    customPromptRule:
      "神名 Vajtswv Tus Uas Muaj Hwj Chim Loj Kawg Nkaus 尽量不拆分；迫不得已放不下时仅允许按固定位置切分。",
    notes: "迫害报道专用规格：单行 50 字符，同屏双行 100 字符",
  }),
  charSpec("he", "希伯来语", ["希伯来", "hebrew", "he"], 2, {
    fontFamily: "Arial",
    dir: "rtl",
    singleMax: 46,
    doubleMax: 75,
    softNoBreakMax: 49,
    earlySplitSentenceMin: 66,
    compactSameScreenMax: 75,
    notes: "从右向左排列，单行 46，双行最多 75",
  }),
  charSpec("ja", "日语", ["日文", "日本", "japanese", "ja"], 2, {
    fontFamily: "Noto Sans JP",
    singleMax: 22,
    doubleMax: 42,
    softNoBreakMax: 23,
    earlySplitSentenceMin: 36,
    compactSameScreenMax: 42,
    sentenceEndChars: ["。", "？", "！", "…", "?", "!"],
    isJapanese: true,
    notes: "单行上限 22 字符；标点后断行；去句末句逗保留？！…；句中有句号优先断行并删中间句号",
  }),

  // Tier 3: Visual Ruler languages (12pt Regular calibrated pixel width measurement with official ruler strings)
  rulerSpec("hi", "印地语", ["印地", "hindi", "hi"], 3, "देखिये, हम यहाँ असली माल बेचते हैं, जो लेबल पर लिखा", {
    fixedRulerPx: 342,
    sentenceEndChars: ["।", ".", "?", "!", "…"],
    notes: "Win 断行+字幕检查尺子（Arial 12号 Regular），兼容天城文句号「।」",
  }),
  rulerSpec("ar", "阿拉伯语", ["阿拉伯", "阿语", "arabic", "ar"], 3, "وكنت مسؤولة بصورة رئيسية عن عمل سقاية المؤمنين الجدد.", {
    dir: "rtl",
    fixedRulerPx: 320,
    sentenceEndChars: [".", "؟", "!", "…", "?"],
    notes: "列宽 320px，12号 Arial Regular，从右向左排列（RTL），兼容阿语问号「؟」",
  }),
  rulerSpec("my", "缅甸语", ["缅语", "缅甸", "burmese", "myanmar", "my"], 3, "အနန္တတန်ခိုးရှင်ဘုရားသခင်က သမ္မာတရားတွေအများက", {
    fixedRulerPx: 347,
    sentenceEndChars: ["။", ".", "?", "!"],
    notes: "Arial 12号 Regular 尺子，兼容缅文句号「။」",
  }),
  rulerSpec("th", "泰语", ["泰文", "泰国", "thai", "th"], 3, "เพราะว่าจะมีพระคริสต์เทียมเท็จ และผู้เผยพระวจน", {
    fixedRulerPx: 287,
    notes: "Arial 12号 Regular 尺子；双空格表句号、单空格表逗号，保留句内多空格，仅去首尾及@两侧空格",
  }),
  rulerSpec("ne", "尼泊尔语", ["尼泊尔", "nepali", "ne"], 3, "परमेश्‍वरको साँचो आज्ञापालन गर्नको लागि होइन।", {
    fixedRulerPx: 353,
    sentenceEndChars: ["।", ".", "?", "!"],
    notes: "Arial 12号 Regular 尺子，兼容句号「।」",
  }),
  rulerSpec("ko", "韩语", ["朝鲜语", "韩文", "korean", "ko"], 3, "‘3서’ 사인을 강요했지만 저는 끝까지 거부했어요", {
    fixedRulerPx: 342,
    notes: "Arial 12号 Regular 尺子；屏尾及 @ 前仅保留问号、叹号、省略号、引号，其余句逗标点自动去掉",
  }),
  rulerSpec("lo", "老挝语", ["老挝", "老挝文", "lao", "lo"], 3, "ຕິດຕາມຊົມ ຍຸກໃໝ່ ແລະ ຕິດຕາມຊີວິດໃນຄຣິສຕະຈັກ", {
    fixedRulerPx: 326,
    notes: "Arial 12号 Regular 尺子；屏尾以逗号、分号结尾的自动去掉，句中保留",
  }),
  rulerSpec("hy", "亚美尼亚语", ["亚美尼亚", "亚美语", "armenian", "hy"], 3, "Տիրոջ հավատացյալների մեծագույն հույսը Նրա վե", {
    fontFamily: "Noto Sans Armenian",
    fixedRulerPx: 352,
    sentenceEndChars: ["։", "…"],
    notes: "Noto Sans Armenian 12号 Regular 尺子；问号「՞」与叹号「՜」均在句中单词重音上不会出现在句尾，句点为「։」且置于引号外面",
    customPromptRule:
      "亚美尼亚语特殊标点铁律：问号「՞」与感叹号「՜」标在句子中间单词的重音元音上、绝不会出现在结尾（切勿将带 ՞ 或 ՜ 的句中单词误判为句尾而强行断屏）；真正的句末句点为「։」（置于闭引号或括号外面，如 «...»։）；句中单点「. / ․」与「՝」为分号/冒号停顿，属于自然意群切分点；严禁将连词/前置词（և, ու, որ, թե, եթե, երբ, բայց, իսկ, առանց, ըստ）留在行尾，严禁将后置系动词/后置词（է, են, էր, էին, եմ, համար, մասին, հետ, մեջ, վրա）孤立在下一行行首。",
  }),
  rulerSpec("mn", "蒙古语", ["蒙语", "蒙文", "蒙古", "mongolian", "mn"], 3, "Бурханыг гэх хайраасаа болоод чи амьд үлдсэнэ", {
    fontFamily: "Times New Roman",
    fixedRulerPx: 328,
    singleMax: 45,
    doubleMax: 84,
    notes: "Times New Roman 12号 Regular 尺子（单行参考 45 字符，双行最多 84；破折号断行时置于上一行尾）",
  }),
  rulerSpec("km", "高棉语", ["柬埔寨语", "高棉", "khmer", "km"], 3, "បងប្អូនប្រុសស្រីអើយ តើឯងរាល់គ្នាកំពុងរង់ចាំអ្វីទៀត?", {
    fontFamily: "Khmer",
    fixedRulerPx: 368,
    sentenceEndChars: ["។", "?", "!"],
    notes: "Khmer 12号 Regular 尺子，兼容句号「។」",
  }),
  rulerSpec("ka", "格鲁吉亚语", ["格鲁吉亚", "格语", "乔治亚语", "georgian", "ka"], 3, "უკანასკნელ დღეებში უფალი იესო ხორცშესხმულ", {
    fontFamily: "Noto Sans Georgian",
    fixedRulerPx: 345,
    sentenceEndChars: [".", "?", "!", "…"],
    notes: "Noto Sans Georgian 12号 Regular 尺子；无大小写区分，双引号「„ “」、单引号「«»」，兼容「?.. / !..」",
    customPromptRule:
      "格鲁吉亚语无大小写区分，双引号为「„...“」（注意 “ 为右闭引号）、单引号为「«...»」，兼容三字符问叹省略号「?..」与「!..」；严禁将否定词（არ, ვერ, ნუ, აღარ, ვეღარ）与其后的动词拆开；严禁将连词（და, ან, მაგრამ, ხოლო, რომ, თუ, რათა, რადგან）留在行尾，优先在逗号、分号、破折号或从句连词（რომ, რადგან, როდესაც, რათა, მაგრამ）前自然断行。",
  }),
];

function normKey(s: string): string {
  return (s || "").trim().toLowerCase().replace(/\s+/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const HAN_RE = /[\u4e00-\u9fff]/;

export function getBuiltinLineBreakSpec(code: string): LineBreakLanguageSpec | undefined {
  return LINEBREAK_LANGUAGE_SPECS.find((s) => s.code === code);
}

/**
 * Returns all active language specs (34 built-in specs with any user overrides applied + newly added custom languages).
 */
export function getActiveLineBreakSpecs(): LineBreakLanguageSpec[] {
  const customMap = getCustomLineBreakSpecsMap();
  const seen = new Set<string>();
  const merged: LineBreakLanguageSpec[] = [];

  for (const builtin of LINEBREAK_LANGUAGE_SPECS) {
    seen.add(builtin.code);
    merged.push(customMap[builtin.code] ? { ...builtin, ...customMap[builtin.code], isCustom: false } : builtin);
  }
  for (const [code, custom] of Object.entries(customMap)) {
    if (!seen.has(code)) {
      merged.push({ ...custom, isCustom: true });
    }
  }
  return merged;
}

export function detectLanguageSpecFromText(nameOrCode: string): LineBreakLanguageSpec | null {
  const raw = (nameOrCode || "").trim();
  if (!raw) return null;
  const q = normKey(raw);
  const allSpecs = getActiveLineBreakSpecs();

  // 1. Exact match on code, name, or alias
  for (const spec of allSpecs) {
    if (
      normKey(spec.code) === q ||
      normKey(spec.name) === q ||
      spec.aliases.some((a) => normKey(a) === q)
    ) {
      return spec;
    }
  }

  // 2. Longest-first substring match for CJK names/aliases, and word-boundary match for ASCII names/aliases
  const candidates: Array<{ key: string; isHan: boolean; spec: LineBreakLanguageSpec }> = [];
  for (const spec of allSpecs) {
    for (const label of [spec.name, ...spec.aliases]) {
      const k = normKey(label);
      if (k.length < 2) continue;
      candidates.push({ key: k, isHan: HAN_RE.test(k), spec });
    }
  }
  candidates.sort((a, b) => b.key.length - a.key.length);

  for (const cand of candidates) {
    if (cand.isHan) {
      if (q.includes(cand.key)) return cand.spec;
    } else if (cand.key.length >= 3) {
      const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(cand.key)}([^a-z0-9]|$)`, "i");
      if (re.test(raw)) return cand.spec;
    }
  }

  return null;
}

export function resolveLineBreakSpec(nameOrCode: string): LineBreakLanguageSpec {
  return detectLanguageSpecFromText(nameOrCode) ?? getActiveLineBreakSpecs()[0];
}
