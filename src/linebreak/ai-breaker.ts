import {
  GeminiAbortedError,
  GeminiPoolExhaustedError,
  type GeminiPoolClient,
} from "../ai/gemini-client";
import { diagLog } from "../platform/diag-log";
import { computePlanConfidence, isAgentOverrideSafe, parseBrokenScreensToPlan } from "./agent-review";
import {
  createSubtitleMeasurer,
  ensureRulerFontReady,
  type SubtitleMeasurer,
} from "./measurer";
import type {
  ImportedSubtitleSheet,
  LineBreakLanguageSpec,
  ProcessedSubtitleRow,
  SubtitleLineBreakRun,
} from "./types";
import {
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
  type SyntacticBreakCandidate,
  tokenizeSubtitle,
} from "./validator";

const DEFAULT_AI_BATCH_SIZE = 35;

export class LineBreakPausedError extends Error {
  readonly completedAiRows: number;
  readonly totalAiRows: number;
  readonly isKeyError: boolean;
  readonly partialAiCache: Record<number, { srcText: string; row: ProcessedSubtitleRow }>;

  constructor(opts: {
    message: string;
    completedAiRows: number;
    totalAiRows: number;
    isKeyError: boolean;
    partialAiCache: Record<number, { srcText: string; row: ProcessedSubtitleRow }>;
  }) {
    super(opts.message);
    this.name = "LineBreakPausedError";
    this.completedAiRows = opts.completedAiRows;
    this.totalAiRows = opts.totalAiRows;
    this.isKeyError = opts.isKeyError;
    this.partialAiCache = opts.partialAiCache;
  }
}

const AI_LINEBREAK_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          clauseBreaks: {
            type: "array",
            description:
              "第一步（纯语义意群切分）：先忽略字数均分，找出句内所有完整意群/主从分句/谓语与状语之间的自然边界词序号（升序，不含0与N）。",
            items: { type: "integer" },
          },
          screenEnds: {
            type: "array",
            description:
              "第二步A（分屏映射）：每屏结束的右开词序号，跨屏点必须优先对齐顶层 clauseBreaks 使每屏独立表达一层完整意思；最后一屏必须等于总词数 N。",
            items: { type: "integer" },
          },
          atSplits: {
            type: "array",
            description:
              "第二步B（屏内换行映射）：与 screenEnds 等长，每屏若 > 单行上限则填对齐意群边界的全局 @ 词序号，若 ≤ 单行上限则填 null。",
            items: { type: "integer", nullable: true },
          },
          compactSameScreen: { type: "boolean" },
        },
        required: ["id", "clauseBreaks", "screenEnds", "atSplits"],
      },
    },
  },
  required: ["items"],
};

interface PendingAiRow {
  id: string;
  rowIndex: number;
  lineLabel: string;
  roleLabel: string;
  isCitation: boolean;
  tokens: SubtitleToken[];
  chineseRef: string;
  englishRef: string;
  prevTargetContext: string;
  nextTargetContext: string;
  rowCtx: RowBreakContext;
  citationHintPlan?: SyntacticBreakCandidate;
  totalMeasured: number;
  hasTwoSentences: boolean;
}

function formatIndexedTokensWithCumulative(
  tokens: SubtitleToken[],
  measurer: SubtitleMeasurer,
): string {
  return tokens
    .map((tok, idx) => {
      const cum = measurer.measure(renderTokenSlice(tokens, 0, idx + 1, null, measurer.spec));
      return `[${idx}|${cum}]${tok.text}`;
    })
    .join(" ");
}

function buildContinuousPassageBlock(
  batch: PendingAiRow[],
  sheet: ImportedSubtitleSheet,
): string {
  if (batch.length === 0 || sheet.rows.length === 0) return "";
  const colMap = sheet.columnMap;
  const targetRowSet = new Set(batch.map((b) => b.rowIndex));
  const includedIndices = new Set<number>();

  for (const item of batch) {
    const lo = Math.max(0, item.rowIndex - 3);
    const hi = Math.min(sheet.rows.length - 1, item.rowIndex + 2);
    for (let idx = lo; idx <= hi; idx += 1) {
      includedIndices.add(idx);
    }
  }

  const sorted = [...includedIndices].sort((a, b) => a - b);
  const lines: string[] = [];
  let prevIdx = -1;

  for (const idx of sorted) {
    const r = sheet.rows[idx];
    if (!r) continue;
    const rawTarget = (r.rawCells[colMap.targetCol] ?? "")
      .replace(/@/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!rawTarget) continue;

    if (prevIdx >= 0 && idx > prevIdx + 1) {
      lines.push("  ...");
    }
    prevIdx = idx;

    const lineNo =
      (colMap.lineCol >= 0 ? (r.rawCells[colMap.lineCol] ?? "").trim() : "") ||
      String(r.excelRowNumber);
    const role =
      colMap.characterCol >= 0
        ? (r.rawCells[colMap.characterCol] ?? "").replace(/\s+/g, " ").trim()
        : "";
    const zh =
      colMap.chineseCol >= 0
        ? (r.rawCells[colMap.chineseCol] ?? "").replace(/\s+/g, " ").trim()
        : "";
    const marker = targetRowSet.has(idx) ? "*" : " ";
    const roleTag = role ? `[${role.slice(0, 18)}] ` : "";
    const zhSuffix = zh ? ` | ${zh.length > 70 ? `${zh.slice(0, 68)}…` : zh}` : "";
    lines.push(`  ${marker}#${lineNo} ${roleTag}${rawTarget}${zhSuffix}`);
  }

  if (lines.length === 0) return "";
  return [
    `## 本批所属整段连续剧本语境（只读全局视角，标 * 为本批待断行条目，其余为穿插短句）`,
    ...lines,
  ].join("\n");
}

function buildSystemInstruction(spec: LineBreakLanguageSpec, measurer: SubtitleMeasurer): string {
  const isCharMode = spec.mode === "char";
  const phraseCushionCap = isCharMode ? measurer.softNoBreakLimit + 1 : measurer.softNoBreakLimit;
  const unitLabel = isCharMode ? "字符" : "标尺等效单位（46=1倍尺子宽，84=同屏双行上限）";

  const coreRulesBlock = isCharMode
    ? [
        `## 核心断行与分屏三大原则、五条量化准则与六大技巧（100% 对齐多语种人工审校标准）`,
        `1. **【第一原则·绝对底线】最小紧密意群与专名绝不可拆（宁可单行微超至 ${phraseCushionCap} 或分两屏，绝不拆词组）**：`,
        `   - 严禁拆散：神圣称谓与教会/栏目专名（“全能神”、“全能神教会”、《节目标题/书名》、政府机构名）、语法强绑定结构（反身动词如保加语 \`страхувайки се\`、后置物主词如 \`съпругата ми / дома си\`、第二位置附着词如塞语 \`osuđena je\`、后置动词前缀如马扎尔语 \`nem ismerhetik meg / vett észre\`、荷兰语 \`gerust zijn\` 与可分动词小词、带点号的序数日期如 \`10. decembra 2025. godine\`、复合介词与名形固定搭配）。`,
        `   - 严禁将冠词、前置介词、从句连词、否定词、助动词孤立留在行尾或上一屏末尾（注：引导引号/大写专名标题的介词如 \`volumen uno de@"La Palabra..."\`、\`Selamat datang di@Kerajaan...\`，以及荷语/印尼语主句动词后的 \`besefte dat@...\` / \`berpikir bahwa@...\` 允许留在上行末尾使上下行匀称）。`,
        `   - **单行 ${measurer.singleLimit} 严格优先（单行上限 = ${measurer.singleLimit}；同屏双行总上限 = ${measurer.doubleLimit}）**：常规单行**优先寻找 @ 前后均 ≤ ${measurer.singleLimit} 的自然意群切点**！仅当 ≤ ${measurer.singleLimit} 范围内**确实找不到任何不拆碎专有名词/核心固定词组的切点**（或在逗号处仅微超 1~2 字至 47~48）时，才允许放宽至 ${measurer.singleLimit + 1}~${phraseCushionCap} 字符；只要存在 ≤ ${measurer.singleLimit} 且均衡的合理意群切点（如 \`31@42\`、\`33@40\`、\`38@45\`），就不要放任单行超到 47~50！`,
        `2. **【第二原则·分屏红线】紧凑单句优先保同屏，严防碎拆**：`,
        `   - **85~89 紧凑单句优先保 1 屏双行**：总长在 ${measurer.doubleLimit + 1}~89 字符且无句中独立句末标点时，**只要存在 @ 前后均严格 ≤ ${measurer.singleLimit} 的自然意群切点（如 \`41@43\`、\`44@44\`、\`45@41\`、或逗号处 \`37@46\`），优先设 \`compactSameScreen: true\` 保留在 1 屏双行**，严禁为卡 ${measurer.doubleLimit} 强拆出 < 22 字的碎头屏（如 13 字 \`aku berbohong\`）！仅当总长 > 89、或 1 屏无论怎么断都会超 ${measurer.singleLimit}、或含强转折/独立分句时才拆 2 屏。`,
        `   - **未超 ${measurer.doubleLimit} 尽量保同屏双行，110~140 长句优先 2 屏不碎成 3 个单行屏**：总长 ≤ ${measurer.doubleLimit} 且无句中句末标点（\`. ? ! ;\`）的完整单句，优先保留在 **1 屏双行**（加 1 个 @），绝不要把 55~84 字符的紧凑单句无故拆成琐碎两屏；110~140 字符长句若能拆为 2 屏（如 1 屏双行 ≤84 + 1 屏单行 ≤46）且每行 ≤ ${measurer.singleLimit}，优先 2 屏而非 3 个单行屏。`,
        `   - **严禁句中独立句末标点同屏（禁 .@ / ?@ / !@）**：句中含独立句号/问号/叹号构成前后两句完整话时（注意排除缩写 \`Vol. / г.\` 及序数日期点号 \`2025. godine / 10. Oktober\`！），必须拆成 2 屏。`,
        `3. **【第三原则·同屏匀称美学】大语法切点若导致前后差距悬殊，必须主动退求“次级意群均衡点”**：`,
        `   - **同屏匀称度准则（消灭“差距大不美观”）**：同屏双行理想短行 ≥ 18 字符、短行/长行比例 ≥ 0.55（两行字数差尽量 ≤ 16 字符）。在总长 48~76 的同屏双行中，**严禁切出短行 ≤ 15 字符且短长比 < 0.42（两行相差 > 22 字符，如 \`10@40\`、\`12@45\`、\`45@11\`）的悬殊断行**（唯一例外：冒号/引号直接引语或确无任何不破词组的次级切点）。`,
        `   - **${measurer.singleLimit + 1}~${measurer.softNoBreakLimit} 软免断准则（严格慎用）**：总长在 ${measurer.singleLimit + 1}~${measurer.softNoBreakLimit} 的普通单句，**只要句中有自然且短侧 ≥ 16 字符的意群切点（如 \`27@21\`、\`31@16\`），必须正常加 @**！只有当怎么断都会切出 < 16 字极短尾巴（如 \`Selain itu,@...\` 11@35）或撕裂专名/书名时，才可设 \`atSplits: [null]\` 保持单行。`,
        `4. **【必须掌握的人工审校六大实战技巧】**：`,
        `   - **技巧1（治头轻脚重 10@40）越过句首短状语/短主语**：句首短状语或单字主语 ≤ 15 字（如 \`Por ejemplo,\`、\`Certa manhã,\`、\`Mozambique\`、\`Hari ini,\`、\`W tamtym czasie\`、\`Pas later,\`）在同屏双行中**必须跳过该句首逗号/词界**，把后面的主语（或主语+动词）吸纳进上行，改在主谓之间或动宾/修饰语之间均衡切开（如 \`Certa manhã, duas policiais@amarraram nossas mãos com corda\` 27@31，严禁 \`Certa manhã,@duas policiais...\` 12@46）！`,
        `   - **技巧2（治短主句从句 11@42）越过短主句进入从句内部再断**：当主句极短 ≤ 16 字（如 \`Grozili, że...\`、\`Wiedziałem, że...\`、\`Um homem disse que...\`、\`Solía pensar que...\`），不要在 \`que/że/dat\` 前一刀切，而是**把连词及从句主语/前半小句吸纳进第一行**，在从句内部的谓语或宾语处切开（如 \`Grozili, że jeśli nie podpiszemy@„Trzech oświadczeń”,\` 32@20、\`Um homem disse que podia@mexer os pauzinhos para nós,\` 24@28；关系从句则断在先行词之后、关系代词 \`die/ko/koji/yang\` 之前，但严禁拆开短泛指词 \`orang@yang / didikan@yang\`）。`,
        `   - **技巧3（治头重脚轻 44@11）防句尾孤立小尾巴**：若上行塞满 40+ 字会导致下行只剩 ≤ 13 字短动词或短尾巴（如 \`...van het spirituele rijk@kunnen zien\` 46@12、\`...vigiadas e assediadas@pela polícia\` 42@13），**主动往前退一个意群节点**（在定语修饰层前或并列连词 \`e / en / и / y / dan\` 前断开，切成 \`22@36\`、\`29@26\`）。`,
        `   - **技巧4（治分屏位置不自然）两屏“短引子单行 + 重主干双行”剥离法**：拆 2 屏时**绝不追求两屏字数相等**！应把句首**时间/条件状语或前置引导分句**干净地单独列为**第 1 屏（单行 10~44 字，不加 @）**，把后面完整的**主谓宾主干**整块留给**第 2 屏（双行 50~82 字，加 1 个 @）**（如 \`En 2022, || muchas personas que tenían sed de la verdad@escucharon la voz de Dios\`、\`Erst als ihr Zustand lebensbedrohlich wurde, || wagte sie es, sich mit einem geliehenen Ausweis@für eine Operation einweisen zu lassen.\`；严禁让第 1 屏吃进主句的一半把谓语孤立扔到第 2 屏！）。`,
        `   - **技巧5（并列动作保动宾）**：并列谓语先让第一个“动词+自身短宾语”完整收尾，统一在并列连词（\`y / e / и / i / en / dan / und\`）前断开（如 \`напуснахме дома си@и наехме жилище...\`，严禁 \`напуснахме@дома си и...\`）。`,
        `   - **技巧6（出处行 isCitation=true 特例）**：书名/诗歌出处行（Subtitle/摘自）一律保持 **1 屏（\`screenEnds: [N]\`）** 且原文一字不改，优先在具体篇名之前（开引号前或总分类句点后）加 **1 个 @**。`,
      ]
    : [
        `## 核心断行与分屏业务规则（标尺语种严格按《字幕稿制作说明》执行）`,
        `1. **意思完整绝对优先**：每一屏、每一行必须保持完整词组与意群，绝不从单词中间、前缀与词根之间、复合动词或神圣称谓（“神”、“全能神”、“全能神教会”）中间拆开；连词/引导词不可孤立留在行尾，后置词不可孤立在行首。`,
        `2. **遵守单行（单行上限 = ${measurer.singleLimit}；同屏双行总上限 = ${measurer.doubleLimit}）标尺上限**：单屏 ≤ ${measurer.singleLimit} 不加 @；单屏 > ${measurer.singleLimit} 且 ≤ ${measurer.doubleLimit} 在自然意群与空格/标点处加 1 个 @（兼顾上下行视觉均衡，避免极端长短悬殊；47~${measurer.softNoBreakLimit} 若断行必破词组可设 \`atSplits: [null]\`）；超 ${measurer.doubleLimit} 或含多个独立句子时按完整分句拆成多屏。`,
        `3. **出处行特例（isCitation=true）**：保持 1 屏（\`screenEnds: [N]\`）+ 1 个 @，原文一字不改。`,
      ];

  return [
    `你是专业的多语种视频字幕断行与分屏专家。当前目标语种：${spec.name}（度量单位：${unitLabel}）。`,
    `每个词前标有 [词序号|从头累计长度]，总词数为 tokens=N（词序号 0 到 N-1）。你只允许返回当前条目「外文分词」的词序号切分方案，绝不修改原文。`,
    `提示词顶部附有「整段连续剧本语境(只读)」，每个条目亦附有「上句语境(只读)」与「下句语境(只读)」，帮助你通盘把握整段叙事逻辑、跨时间轴从句衔接及排比句节奏；切勿将前后句词数混入当前条目！`,
    ``,
    `## 强制两步推理与索引格式铁律（务必先拆意群层级、再结合匀称度落标尺！）`,
    `1. **第一步 \`clauseBreaks\`（多层级意群边界分解）**：`,
    `   - 通读整段剧本与中英参考，找出当前句内所有**语义自然、不破固定词组的一级分句边界与次级意群边界**（如：主从句交界、并列连词前、主语与谓语之间、完整「动+宾」与后置「介词短语/目的原因状语」之间、标点之后），按升序填入 \`clauseBreaks\`。`,
    `2. **第二步A \`screenEnds\`（右开分屏边界数组）**：`,
    `   - 每屏结束位置的【下一个词序号】，最后一屏的结束值**必须等于总词数 N**（绝不能填 N-1）！`,
    `   - 若需拆多屏，跨屏切点必须从 \`clauseBreaks\` 中挑选**最顶层的分句/前置状语边界**（运用技巧4“短引子单行 + 重主干双行”），确保每一屏单独拎出来都是一层完整意思！`,
    `   - 单屏示例（共 12 个词，序号 0..11）：\`screenEnds: [12]\`；两屏示例（第1屏 0..5，第2屏 6..15）：\`screenEnds: [6, 16]\`。`,
    `3. **第二步B \`atSplits\`（全局词序号数组，长度与 screenEnds 一致）**：`,
    `   - 每一屏内部加 @ 的**全局词序号 k**（上行为 [屏起点..k-1]，下行为 [k..屏终点-1]），从该屏内的 \`clauseBreaks\` 中优先选择**既不拆词组、又使上下行长度匀称（避免 ≤15 字配 ≥35 字悬殊比例）**的意群边界；若该屏总长 ≤ ${measurer.singleLimit}（或 47~${measurer.softNoBreakLimit} 软免断）填 \`null\`！`,
    ``,
    ...coreRulesBlock,
    ...(measurer.globalCustomPrompt
      ? [`5. **团队全局补充断行要求（最高优先级执行）**：\n   ${measurer.globalCustomPrompt}`]
      : []),
    ...(spec.customPromptRule
      ? [`6. **${spec.name}专属补充断行要求（最高优先级执行）**：\n   ${spec.customPromptRule}`]
      : []),
    ...(spec.code === "id"
      ? [
          `7. **印尼语纯文本终审细则**：`,
          `   - 【称呼逗号优先落 @】句首称呼逗号（如 \`Saudara-saudari,@pertemuan kita akan segera berakhir.\`、\`Teman-teman,@...\`）属于完整独立呼语，优先顺逗号后落 @，不要忽略逗号拆断后面的主谓结构。`,
          `   - 【严格保护核心词组与专名】严禁拆开教会全名与地名（\`Gereja Tuhan Yang Mahakuasa Braga, Portugal\` 整体置于同行，可在 \`dari@Gereja...\` 处断）、严禁拆开动宾与固定双词搭配（\`mendapat manfaat\`、\`kesaksian pengalaman\`、\`jalan masuk kehidupan\`、\`manusia super\`、\`orang biasa\`、\`luar biasa\`、\`tanggung jawab\`、\`kerja sama\`、\`orang-orang baru\`）。`,
          `   - 【85~89 紧凑单句保 1 屏 & 控 ≤46】84~89 字无独立句末标点且存在 @ 前后均 ≤46 切点时优先保 1 屏（如 \`41@43\`、\`44@44\`、\`45@41\`），严禁拆出 <20 字碎头屏（如 \`aku berbohong\`）；存在 ≤46 均衡切点（如 \`31@42\`、\`33@40\`、\`38@45\`）时优先控在 ≤46，不轻易放任 48~50 超字。`,
        ]
      : []),
    ...(spec.code === "es"
      ? [
          `7. **美西语纯文本终审细则**：`,
          `   - 【严禁行尾/屏尾虚词残留】禁止在 @ 前或屏尾留下裸连词 \`que\`（正确：\`sino para que los demás@me tuvieran...\`、\`creer@que...\`，严禁 \`para que@...\` / \`de que@...\`）、前置介词（引号书名前的 \`volumen uno de@"..."\` 除外）、冠词、弱代词（\`me, te, se, le, lo, nos\`）、否定词 \`no\`、带逗号裸连词（\`y,@ / pero,@ / sino,@\`）或程度副词（\`muy, tan, menos, solo, casi\`）。`,
          `   - 【保护复合结构与固定搭配】复合介词（\`a través de, de acuerdo con, en consonancia con, con tal de, a lo largo de, gracias a, pese a, debido a, a pesar de, en lugar de, por encima de\`）整体前断；概数词+数字（\`aproximadamente 60\`）、动词短语 \`darse cuenta de que\`（严禁跨屏拆成 \`dado cuenta || de que\`）、使役 \`hace que\`、专名 \`Iglesia de Dios Todopoderoso\` 严禁拆散。`,
          `   - 【同屏匀称与两屏剥离】同屏双行遇到句首短状语/短主谓（如 \`Por ejemplo,\`、\`Por lo tanto,\`、\`Mozambique\`、\`Hoy eres Tú\`、\`y aceptaron\` ≤14 字）时，务必运用技巧1/2向后延伸到次级意群切分（如 \`Por lo tanto, si queremos@ser salvados por Dios,\` 25@22、\`y aceptaron la aparición y obra@de Dios Todopoderoso.\` 31@21）；拆 2 屏时优先将前置时间/条件状语单列第 1 屏（如 \`En 2022, || muchas personas...@escucharon...\`）。`,
        ]
      : []),
  ].join("\n");
}

function formatPendingItemPromptBlock(
  item: PendingAiRow,
  measurer: SubtitleMeasurer,
  violationReason?: string,
): string {
  const dur = item.rowCtx.durationSec ?? 0;
  const meta = [
    `id="${item.id}"`,
    item.lineLabel ? `line="#${item.lineLabel}"` : "",
    `tokens=${item.tokens.length}`,
    `totalLen=${item.totalMeasured}`,
    dur > 0 ? `duration=${dur.toFixed(2)}s` : "",
    item.isCitation ? `isCitation=true(保持单屏加1个@)` : "",
    item.hasTwoSentences ? `含多个独立句子` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const refs = [
    item.prevTargetContext ? `  上句语境(只读): ${item.prevTargetContext}` : "",
    item.chineseRef ? `  中文参考: ${item.chineseRef}` : "",
    item.englishRef ? `  英文参考: ${item.englishRef}` : "",
    item.nextTargetContext ? `  下句语境(只读): ${item.nextTargetContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  // Deliberately omit mechanical equal-length local candidates for dialogue rows so AI thinks from pure meaning first!
  const citationHint =
    item.isCitation && item.citationHintPlan
      ? `  出处篇名参考切点: screenEnds=${JSON.stringify(item.citationHintPlan.plan.screenEnds)}, atSplits=${JSON.stringify(item.citationHintPlan.plan.atSplits)} => ${item.citationHintPlan.preview}`
      : "";
  const repairLine = violationReason
    ? `  ⚠ 上次方案违例诊断（务必修正）: ${violationReason}`
    : "";
  return [
    `### 条目 ${meta}`,
    refs,
    citationHint,
    repairLine,
    `  外文分词: ${formatIndexedTokensWithCumulative(item.tokens, measurer)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function callGeminiBatch(
  batch: PendingAiRow[],
  sheet: ImportedSubtitleSheet,
  spec: LineBreakLanguageSpec,
  measurer: SubtitleMeasurer,
  gemini: GeminiPoolClient,
  repairReasons?: Map<string, string>,
  signal?: AbortSignal,
): Promise<Map<string, IndexBreakPlan>> {
  const sys = buildSystemInstruction(spec, measurer);
  const passageBlock = repairReasons ? "" : buildContinuousPassageBlock(batch, sheet);
  const promptLines = batch.map((item) =>
    formatPendingItemPromptBlock(item, measurer, repairReasons?.get(item.id)),
  );
  const headerIntro = repairReasons
    ? `以下 ${batch.length} 条字幕在上一轮切分中触发了硬性字数或语法红线，请严格根据每条的「⚠ 上次方案违例诊断」重新先分解意群（clauseBreaks）再输出满足所有硬红线且意思完整的 screenEnds 与 atSplits JSON：`
    : `请先通读下方「整段连续剧本语境」把握上下文逻辑，再为以下 ${batch.length} 条待断行字幕先分解语义意群（clauseBreaks），并输出最优 screenEnds 与 atSplits JSON：`;

  const resp = await gemini.generateStructuredJson<{
    items?: Array<{
      id: string;
      clauseBreaks?: number[];
      screenEnds: number[];
      atSplits: Array<number | null>;
      compactSameScreen?: boolean;
    }>;
  }>(
    {
      systemInstruction: sys,
      userPrompt: [headerIntro, passageBlock, promptLines.join("\n\n")]
        .filter(Boolean)
        .join("\n\n"),
      jsonSchema: AI_LINEBREAK_SCHEMA,
    },
    {
      ...(repairReasons ? { useReviewModel: true } : {}),
      signal,
    },
  );

  const map = new Map<string, IndexBreakPlan>();
  for (const it of resp.items ?? []) {
    if (!it || typeof it.id !== "string" || !Array.isArray(it.screenEnds)) continue;
    const normalizedAts = (it.atSplits ?? []).map((v) =>
      typeof v === "number" && v > 0 ? v : null,
    );
    map.set(it.id, {
      screenEnds: it.screenEnds,
      atSplits: normalizedAts,
      compactSameScreen: Boolean(it.compactSameScreen),
    });
  }
  return map;
}

interface ValidatedAiCandidate {
  accepted: boolean;
  finalized: ProcessedSubtitleRow;
  violationReason?: string;
}

function validateAiPlanAgainstRedlines(
  item: PendingAiRow,
  aiPlan: IndexBreakPlan | undefined,
  detFinal: ProcessedSubtitleRow,
  measurer: SubtitleMeasurer,
  langSpec: LineBreakLanguageSpec,
  isRepairConfirmation = false,
): ValidatedAiCandidate {
  const n = item.tokens.length;
  if (!aiPlan || !Array.isArray(aiPlan.screenEnds) || aiPlan.screenEnds.length === 0) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `上一轮未返回 id="${item.id}" 的结果，请务必返回该条目（screenEnds 末尾必须等于 tokens=${n}）。`,
    };
  }

  const category = item.isCitation ? "citation_same_screen" : "needs_break";
  if (item.isCitation) {
    const candidateFinal = evaluateAndFinalizePlan(
      item.rowIndex,
      category,
      item.tokens,
      aiPlan,
      measurer,
      true,
    );
    return { accepted: true, finalized: candidateFinal };
  }

  // Validate raw AI token indices BEFORE evaluateAndFinalizePlan can silently mask violations with mechanical DP
  let prev = 0;
  const rawScreens: string[] = [];
  const normalizedEnds = aiPlan.screenEnds.map((e, i) => {
    const v = Math.trunc(e);
    // Tolerate common off-by-1 inclusive final index (N-1 instead of N) on the last screen
    if (i === aiPlan.screenEnds.length - 1 && n >= 4 && (v === n - 1 || v === n + 1)) {
      return n;
    }
    return v;
  });
  for (let idx = 0; idx < normalizedEnds.length; idx += 1) {
    const end = normalizedEnds[idx];
    if (!Number.isFinite(end) || end <= prev || end > n) {
      return {
        accepted: false,
        finalized: detFinal,
        violationReason: `screenEnds=${JSON.stringify(aiPlan.screenEnds)} 词序号必须严格递增且处于 1..${n} 之间。`,
      };
    }
    const rawAt = aiPlan.atSplits?.[idx];
    const at = typeof rawAt === "number" && Number.isFinite(rawAt) ? Math.trunc(rawAt) : null;
    if (at !== null && (at <= prev || at >= end)) {
      return {
        accepted: false,
        finalized: detFinal,
        violationReason: `第 ${idx + 1} 屏的 atSplits=${at} 必须严格落在该屏词区间 (${prev}..${end - 1}) 内部（若该屏 ≤ ${measurer.singleLimit} 填 null）。`,
      };
    }
    rawScreens.push(renderTokenSlice(item.tokens, prev, end, at, langSpec));
    prev = end;
  }
  if (prev !== n) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `screenEnds=${JSON.stringify(aiPlan.screenEnds)} 最后一个值必须等于总词数 tokens=${n}（不能填 ${prev}）。`,
    };
  }

  const isMulti = rawScreens.length > 1;
  // Guard against choppy <20-char stub splits on 85..89 single-sentence lines when a clean both-<=46 1-screen split exists!
  if (
    !isRepairConfirmation &&
    langSpec.mode === "char" &&
    !langSpec.isJapanese &&
    isMulti &&
    rawScreens.length === 2 &&
    !item.hasTwoSentences &&
    item.totalMeasured <= 89
  ) {
    const s0Len = measurer.measure(rawScreens[0].replace(/@/g, ""));
    const s1Len = measurer.measure(rawScreens[1].replace(/@/g, ""));
    if (Math.min(s0Len, s1Len) < 20) {
      for (let candAt = 1; candAt < n; candAt += 1) {
        const candStr = renderTokenSlice(item.tokens, 0, n, candAt, langSpec);
        const cm = measurer.analyzeScreen(candStr);
        if (
          cm.hasAt &&
          (cm.measuredBeforeAt ?? 999) <= measurer.singleLimit &&
          (cm.measuredAfterAt ?? 999) <= measurer.singleLimit &&
          Math.min(cm.measuredBeforeAt ?? 0, cm.measuredAfterAt ?? 0) >= 24
        ) {
          const testPlan = parseBrokenScreensToPlan(item.tokens, [candStr], langSpec);
          if (testPlan && isAgentOverrideSafe(item.tokens, testPlan, [candStr], measurer)) {
            return {
              accepted: false,
              finalized: detFinal,
              violationReason: `该句总长 ${item.totalMeasured} 拆 2 屏后出现了过碎短屏（${Math.min(s0Len, s1Len)} 字），但同屏双行即可全部 ≤ ${measurer.singleLimit}（例如 ${cm.measuredBeforeAt}@${cm.measuredAfterAt}），请设 compactSameScreen: true 合并回 1 屏双行！`,
            };
          }
        }
      }
    }
  }

  const phraseCushionCap = langSpec.mode === "char" ? measurer.softNoBreakLimit + 1 : measurer.softNoBreakLimit;
  for (let sIdx = 0; sIdx < rawScreens.length; sIdx += 1) {
    const sc = measurer.analyzeScreen(rawScreens[sIdx]);
    if (!sc.hasAt && sc.measuredTotal > (isMulti ? measurer.singleLimit : measurer.softNoBreakLimit)) {
      return {
        accepted: false,
        finalized: detFinal,
        violationReason: `第 ${sIdx + 1} 屏长度为 ${sc.measuredTotal} 且未填 @（上限 ${isMulti ? measurer.singleLimit : measurer.softNoBreakLimit}），必须在该屏完整意群处加 @ 或重新调整分屏点（上次方案：${rawScreens.join(" || ")}）。`,
      };
    }
    // For 47..49 single-screen lines without '@' and without short leading comma stub, require '@' if a clean balanced <=46 break exists
    if (
      !isRepairConfirmation &&
      !isMulti &&
      !sc.hasAt &&
      langSpec.mode === "char" &&
      !langSpec.isJapanese &&
      sc.measuredTotal > measurer.singleLimit &&
      sc.measuredTotal <= measurer.softNoBreakLimit
    ) {
      const startsWithShortCommaClause = /^[^,，]{1,15}[,，]/u.test(rawScreens[0]);
      if (!startsWithShortCommaClause) {
        const detCand = solveOptimalBreakDeterministic(item.tokens, measurer, item.rowCtx);
        if (detCand.screenEnds.length === 1 && detCand.atSplits[0] !== null) {
          const detStr = renderTokenSlice(item.tokens, 0, n, detCand.atSplits[0], langSpec);
          const dm = measurer.analyzeScreen(detStr);
          if (
            dm.hasAt &&
            (dm.measuredBeforeAt ?? 999) <= measurer.singleLimit &&
            (dm.measuredAfterAt ?? 999) <= measurer.singleLimit &&
            Math.min(dm.measuredBeforeAt ?? 0, dm.measuredAfterAt ?? 0) >= 16
          ) {
            return {
              accepted: false,
              finalized: detFinal,
              violationReason: `该句长 ${sc.measuredTotal} 字且不含难断专名，句中存在匀称的 ≤ ${measurer.singleLimit} 意群切点（如 ${dm.measuredBeforeAt}@${dm.measuredAfterAt}），请按规范补加 1 个 @！`,
            };
          }
        }
      }
    }
    if (sc.hasAt) {
      const b = sc.measuredBeforeAt ?? 0;
      const a = sc.measuredAfterAt ?? 0;
      if (b > phraseCushionCap || a > phraseCushionCap) {
        return {
          accepted: false,
          finalized: detFinal,
          violationReason: `第 ${sIdx + 1} 屏换行后上下行长度为 ${b}@${a}，超过弹性硬上限 ${phraseCushionCap}；请调整 @ 位置或拆为多屏（上次方案：${rawScreens.join(" || ")}）。`,
        };
      }
      // If a single screen exceeds doubleLimit (84), BOTH halves MUST strictly be <= singleLimit (46); 41@48 or 39@47 must split into 2 screens!
      if (
        !isMulti &&
        sc.measuredTotal > measurer.doubleLimit &&
        (b > measurer.singleLimit || a > measurer.singleLimit)
      ) {
        return {
          accepted: false,
          finalized: detFinal,
          violationReason: `该句总长 ${sc.measuredTotal} 已超同屏双行上限 ${measurer.doubleLimit}，且同屏切分 ${b}@${a} 存在超过 ${measurer.singleLimit} 的单行，必须按完整分句拆为 2 屏！`,
        };
      }
      // Allow Pass-1 acceptance of 47..48 comma/clause cushions (e.g. "Dok je bila na poternici,@tumor..." 25@48),
      // while checking whether a clean balanced <= singleLimit (46) alternative exists for non-comma 47..50 over-limit splits (e.g. 50@23, 33@50, 47@26)!
      const atIdxRaw = aiPlan.atSplits?.[sIdx];
      const atIdxInt = typeof atIdxRaw === "number" && Number.isFinite(atIdxRaw) ? Math.trunc(atIdxRaw) : null;
      const atLandsOnClausePunct =
        atIdxInt !== null &&
        atIdxInt > 0 &&
        /[,;:\u2014\u2013]$/u.test(item.tokens[atIdxInt - 1].text.trim().replace(/["”»’')]+$/u, ""));
      const allowCommaCushionPass1 =
        langSpec.mode === "char" &&
        sc.measuredTotal <= measurer.doubleLimit &&
        atLandsOnClausePunct &&
        Math.max(b, a) <= measurer.singleLimit + 2 &&
        Math.min(b, a) >= 16;
      const effectiveCap = isRepairConfirmation || allowCommaCushionPass1 ? phraseCushionCap : measurer.singleLimit;
      if (b > effectiveCap || a > effectiveCap) {
        let segStart = 0;
        for (let k = 0; k < sIdx; k += 1) segStart = normalizedEnds[k];
        const segEnd = normalizedEnds[sIdx];
        let hasClean46Alt = false;
        for (let candAt = segStart + 1; candAt < segEnd; candAt += 1) {
          const candStr = renderTokenSlice(item.tokens, segStart, segEnd, candAt, langSpec);
          const cm = measurer.analyzeScreen(candStr);
          if (
            cm.hasAt &&
            (cm.measuredBeforeAt ?? 999) <= measurer.singleLimit &&
            (cm.measuredAfterAt ?? 999) <= measurer.singleLimit &&
            Math.min(cm.measuredBeforeAt ?? 0, cm.measuredAfterAt ?? 0) >= 18
          ) {
            const testScreens = rawScreens.map((orig, idx) => (idx === sIdx ? candStr : orig));
            const testPlan = parseBrokenScreensToPlan(item.tokens, testScreens, langSpec);
            if (testPlan && isAgentOverrideSafe(item.tokens, testPlan, testScreens, measurer)) {
              hasClean46Alt = true;
              break;
            }
          }
        }
        if (hasClean46Alt) {
          return {
            accepted: false,
            finalized: detFinal,
            violationReason: `第 ${sIdx + 1} 屏换行后长度为 ${b}@${a}（超单行上限 ${measurer.singleLimit} 且比例失衡）；请在不拆破固定词组的前提下调整到更匀称的次级意群切点或拆为多屏（上次方案：${rawScreens.join(" || ")}）。`,
          };
        }
      }
    }
  }

  const parsedCand = parseBrokenScreensToPlan(item.tokens, rawScreens, langSpec);
  if (!parsedCand) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `切分结果与原词序列不一致（预览：${rawScreens.join(" || ")}）。`,
    };
  }

  // Only block breaking a 47..48 sentence when it contains a quoted book/show title that deterministic solver protected as unbroken
  const hasQuotedShowTitle = /["«„“].{10,}["»”]/u.test(renderTokenSlice(item.tokens, 0, n, null, langSpec));
  const brokeSoftSingle48 =
    detFinal.status === "soft_kept_single" &&
    hasQuotedShowTitle &&
    item.totalMeasured <= measurer.singleLimit + 3 &&
    rawScreens.length === 1 &&
    rawScreens[0].includes("@");
  if (brokeSoftSingle48) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `该句总长仅 ${item.totalMeasured} 且含不可拆引号栏目名/书名，应保持单行不断（atSplits: [null]）。`,
    };
  }

  if (!isAgentOverrideSafe(item.tokens, parsedCand, rawScreens, measurer)) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `上次方案（${rawScreens.join(" || ")}）触犯了语法硬红线（行尾或屏尾留下了悬空虚词如 que/de/con/para que/冠词/代词/概数词+数字，或存在 <9 字符无标点残词），请改在完整虚词结构或从句引导词【之前】断行！`,
    };
  }

  const candidateFinal = evaluateAndFinalizePlan(
    item.rowIndex,
    category,
    item.tokens,
    parsedCand,
    measurer,
    true,
  );
  return { accepted: true, finalized: candidateFinal };
}

export type CachedAiRowMap = Record<number, { srcText: string; row: ProcessedSubtitleRow }>;

export interface RunLineBreakOptions {
  gemini?: GeminiPoolClient;
  useAi: boolean;
  /** If true, stops and throws LineBreakPausedError when API keys fail/exhaust instead of silent fallback */
  pauseOnKeyExhausted?: boolean;
  /** Pre-completed AI rows from an earlier interrupted run for instant checkpoint resume */
  cachedAiRows?: CachedAiRowMap;
  /** Invoked after each 20-row AI batch completes so checkpoints are persisted continuously */
  onCheckpoint?: (
    cache: CachedAiRowMap,
    completedAiRows: number,
    totalAiRows: number,
  ) => void | Promise<void>;
  /** Optional abort signal for user-initiated pause */
  signal?: AbortSignal;
  /** Optional intra-sheet AI batch concurrency (defaults automatically to key pool concurrency) */
  aiBatchConcurrency?: number;
  /** Optional explicit AI batch size override (otherwise resolved per model: 50 for 20-RPD models, 20 for Lite, 18 for Gemma) */
  batchSizeOverride?: number;
  /** When true, routes only genuinely ambiguous / multi-screen / 74-91 borderline rows to Gemini */
  smartRouting?: boolean;
  /** Enables 1-pass targeted AI self-correction when an item violates hard length or function-word redlines (default: true on live API) */
  enableRedlineRepair?: boolean;
  /** Optional readable label for live log stream (e.g. sheet or batch item title) */
  logLabel?: string;
  onProgress?: (done: number, total: number, text: string) => void;
}

export async function runSubtitleLineBreakPipeline(
  sheet: ImportedSubtitleSheet,
  langSpec: LineBreakLanguageSpec,
  options: RunLineBreakOptions,
): Promise<SubtitleLineBreakRun> {
  const tStart = Date.now();
  const logTag = options.logLabel || `${sheet.sheetName} · ${langSpec.name}`;
  await ensureRulerFontReady(langSpec);
  const measurer = createSubtitleMeasurer(langSpec);
  const colMap = sheet.columnMap;
  const results: ProcessedSubtitleRow[] = new Array(sheet.rows.length);
  const pendingAi: Array<PendingAiRow & { srcText: string }> = [];
  const liveAiCache: CachedAiRowMap = { ...(options.cachedAiRows ?? {}) };
  let preCachedCount = 0;
  let smartLocalCount = 0;

  const isBrowserUi = typeof window !== "undefined";
  let prescreenStep = 0;

  for (const row of sheet.rows) {
    prescreenStep += 1;
    if (isBrowserUi && prescreenStep % 80 === 0) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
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
    const totalM = measurer.measure(clean);
    const chineseRef = colMap.chineseCol >= 0 ? (row.rawCells[colMap.chineseCol] ?? "").trim() : "";
    const englishRef = colMap.englishCol >= 0 ? (row.rawCells[colMap.englishCol] ?? "").trim() : "";
    const rowCtx = buildRowBreakContext({
      inTime: colMap.inTimeCol >= 0 ? row.rawCells[colMap.inTimeCol] : undefined,
      outTime: colMap.outTimeCol >= 0 ? row.rawCells[colMap.outTimeCol] : undefined,
      chineseRef,
      englishRef,
      role: colMap.characterCol >= 0 ? row.rawCells[colMap.characterCol] : undefined,
    });

    const wantsAi =
      options.useAi &&
      (Boolean(options.gemini?.hasKeys) || Boolean(options.pauseOnKeyExhausted)) &&
      tokens.length >= 2;

    if (wantsAi) {
      const cached = liveAiCache[row.rowIndex];
      if (cached && cached.srcText === clean) {
        results[row.rowIndex] = cached.row;
        preCachedCount += 1;
        continue;
      }

      const citationHintPlan = isCitation
        ? (() => {
            const cPlan = solveCitationSameScreen(tokens, measurer);
            const cAt = cPlan.atSplits[0] ?? null;
            return {
              label: "出处篇名切点",
              plan: cPlan,
              preview: renderTokenSlice(tokens, 0, tokens.length, cAt, langSpec),
            };
          })()
        : undefined;
      if (options.smartRouting && !isCitation) {
        const syntacticCandidates = generateTopBreakCandidates(tokens, measurer, rowCtx);
        const detPlan = solveOptimalBreakDeterministic(tokens, measurer, rowCtx);
        const detFinal = evaluateAndFinalizePlan(row.rowIndex, category, tokens, detPlan, measurer, false);
        const conf = computePlanConfidence(tokens, measurer, rowCtx, detFinal, syntacticCandidates.length);
        if (!conf.isAmbiguous) {
          results[row.rowIndex] = detFinal;
          smartLocalCount += 1;
          continue;
        }
      }

      const findNeighborContext = (dir: -1 | 1): string => {
        for (let step = 1; step <= 2; step += 1) {
          const nb = sheet.rows[row.rowIndex + dir * step];
          if (!nb) continue;
          const nbRaw = (nb.rawCells[colMap.targetCol] ?? "").replace(/@/g, " ").replace(/\s+/g, " ").trim();
          if (!nbRaw) continue;
          return nbRaw.length > 110 ? `${nbRaw.slice(0, 108)}…` : nbRaw;
        }
        return "";
      };

      const lineLabel =
        (colMap.lineCol >= 0 ? (row.rawCells[colMap.lineCol] ?? "").trim() : "") ||
        String(row.excelRowNumber);
      const roleLabel =
        colMap.characterCol >= 0 ? (row.rawCells[colMap.characterCol] ?? "").trim() : "";

      pendingAi.push({
        id: `r_${row.rowIndex}`,
        rowIndex: row.rowIndex,
        lineLabel,
        roleLabel,
        srcText: clean,
        isCitation,
        tokens,
        chineseRef,
        englishRef,
        prevTargetContext: isCitation ? "" : findNeighborContext(-1),
        nextTargetContext: isCitation ? "" : findNeighborContext(1),
        rowCtx,
        citationHintPlan,
        totalMeasured: totalM,
        hasTwoSentences: findIndependentSentenceSplits(tokens, measurer).length > 0,
      });
    } else {
      const detPlan = isCitation
        ? solveCitationSameScreen(tokens, measurer)
        : solveOptimalBreakDeterministic(tokens, measurer, rowCtx);
      results[row.rowIndex] = evaluateAndFinalizePlan(
        row.rowIndex,
        category,
        tokens,
        detPlan,
        measurer,
        false,
      );
    }
  }

  const totalAiTarget = preCachedCount + pendingAi.length;
  const shortOrSkipCount = Math.max(0, sheet.rows.length - totalAiTarget - smartLocalCount);

  diagLog.info(
    "断行预筛",
    `[${logTag}] 共 ${sheet.rows.length} 行 → 短句/免断 ${shortOrSkipCount} 行${smartLocalCount > 0 ? `，高置信句法直出 ${smartLocalCount} 行` : ""}，${options.useAi ? `需 AI 精修 ${pendingAi.length} 行${preCachedCount > 0 ? `（断点已缓存 ${preCachedCount} 行）` : ""}` : "纯本地句法模式"}`,
  );

  if (pendingAi.length > 0) {
    if (!options.gemini || !options.gemini.hasKeys) {
      if (options.pauseOnKeyExhausted) {
        throw new LineBreakPausedError({
          message: "未配置可用的 Gemini API Key，已保存进度等待补充 Key 后接续处理",
          completedAiRows: preCachedCount,
          totalAiRows: totalAiTarget,
          isKeyError: true,
          partialAiCache: liveAiCache,
        });
      }
    } else {
      const geminiClient = options.gemini;
      const activeBatchSize = Math.max(
        5,
        Math.trunc(options.batchSizeOverride ?? geminiClient.optimalBatchSize ?? DEFAULT_AI_BATCH_SIZE),
      );
      const batches: Array<Array<PendingAiRow & { srcText: string }>> = [];
      for (let i = 0; i < pendingAi.length; i += activeBatchSize) {
        batches.push(pendingAi.slice(i, i + activeBatchSize));
      }

      let completedRows = preCachedCount;
      const workerCount = Math.max(
        1,
        Math.min(
          8,
          Math.trunc(options.aiBatchConcurrency ?? geminiClient.recommendedConcurrency ?? 1),
        ),
      );
      const actualThreads = Math.min(workerCount, batches.length);

      diagLog.info(
        "多线程调度",
        `[${logTag}] 模型 ${geminiClient.primaryModel}（思考 ${geminiClient.activeThinkingLevel.toUpperCase()}）自动匹配 ${activeBatchSize} 条/批 → 共 ${batches.length} 批，开启 ${actualThreads} 线程并发（整段连续剧本语境 + 先意群后断行 + 违例自动回炉）`,
      );

      options.onProgress?.(
        completedRows,
        totalAiTarget,
        preCachedCount > 0
          ? `从断点接续 ${langSpec.name} AI 断行 (${completedRows}/${totalAiTarget} · 共 ${batches.length} 批 · ${actualThreads} 线程并发)...`
          : `并发请求 ${geminiClient.primaryModel} (${actualThreads} 线程并行 · 每批 ${activeBatchSize} 条 · 共 ${batches.length} 批)...`,
      );

      let nextBatchIdx = 0;
      let fatalPauseErr: LineBreakPausedError | null = null;

      const runOneBatch = async (
        batch: Array<PendingAiRow & { srcText: string }>,
        batchIdx: number,
      ) => {
        if (fatalPauseErr) return;
        if (options.signal?.aborted) {
          fatalPauseErr = new LineBreakPausedError({
            message: `已手动暂停（已完成 ${completedRows}/${totalAiTarget} 条长句断行，可随时继续）`,
            completedAiRows: completedRows,
            totalAiRows: totalAiTarget,
            isKeyError: false,
            partialAiCache: liveAiCache,
          });
          return;
        }

        const batchNum = batchIdx + 1;
        const tBatch = Date.now();
        options.onProgress?.(
          completedRows,
          totalAiTarget,
          `正在请求 ${geminiClient.primaryModel} 第 ${batchNum}/${batches.length} 批 (${completedRows}/${totalAiTarget})...`,
        );
        diagLog.info(
          "AI批次",
          `[${logTag}] 请求第 ${batchNum}/${batches.length} 批（${batch.length} 条 · 模型 ${geminiClient.primaryModel}）...`,
        );

        const allowRepair = options.enableRedlineRepair ?? !geminiClient.hasCustomFetch;
        let aiMap = new Map<string, IndexBreakPlan>();
        let primaryCallSucceeded = false;
        try {
          aiMap = await callGeminiBatch(batch, sheet, langSpec, measurer, geminiClient, undefined, options.signal);
          primaryCallSucceeded = true;
        } catch (firstErr) {
          if (firstErr instanceof GeminiAbortedError || options.signal?.aborted) {
            fatalPauseErr = new LineBreakPausedError({
              message: `已手动暂停（已完成 ${completedRows}/${totalAiTarget} 条长句断行，可随时继续）`,
              completedAiRows: completedRows,
              totalAiRows: totalAiTarget,
              isKeyError: false,
              partialAiCache: liveAiCache,
            });
            return;
          }
          // If a large batch timed out or reset on constrained schema decoding, split in half and retry once
          const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
          let recoveredBySplit = false;
          if (batch.length >= 6 && /504|超时|timeout|fetch failed|500|503/i.test(firstMsg)) {
            try {
              const mid = Math.ceil(batch.length / 2);
              const m1 = await callGeminiBatch(batch.slice(0, mid), sheet, langSpec, measurer, geminiClient, undefined, options.signal);
              const m2 = await callGeminiBatch(batch.slice(mid), sheet, langSpec, measurer, geminiClient, undefined, options.signal);
              aiMap = new Map([...m1, ...m2]);
              recoveredBySplit = true;
              primaryCallSucceeded = true;
            } catch (splitErr) {
              if (splitErr instanceof GeminiAbortedError || options.signal?.aborted) {
                fatalPauseErr = new LineBreakPausedError({
                  message: `已手动暂停（已完成 ${completedRows}/${totalAiTarget} 条长句断行，可随时继续）`,
                  completedAiRows: completedRows,
                  totalAiRows: totalAiTarget,
                  isKeyError: false,
                  partialAiCache: liveAiCache,
                });
                return;
              }
              recoveredBySplit = false;
            }
          }
          if (!recoveredBySplit) {
            const err = firstErr;
            const isPoolExhausted = err instanceof GeminiPoolExhaustedError;
            if (options.pauseOnKeyExhausted) {
              diagLog.warn(
                "LineBreakAI",
                `AI 密钥池暂停保存断点 (${completedRows}/${totalAiTarget}): ${err instanceof Error ? err.message : String(err)}`,
              );
              fatalPauseErr = new LineBreakPausedError({
                message:
                  err instanceof Error
                    ? `${err.message}（已保存进度 ${completedRows}/${totalAiTarget}，更换/补充 Key 后可接续处理）`
                    : `API 请求受限（已保存进度 ${completedRows}/${totalAiTarget}）`,
                completedAiRows: completedRows,
                totalAiRows: totalAiTarget,
                isKeyError: isPoolExhausted || true,
                partialAiCache: liveAiCache,
              });
              return;
            }
            diagLog.warn(
              "LineBreakAI",
              `批次 AI 断行请求异常，该批次回退本地意群规则引擎: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const detByItemId = new Map<string, ProcessedSubtitleRow>();
        const repairTargets: Array<PendingAiRow & { srcText: string }> = [];
        const repairReasons = new Map<string, string>();

        for (const item of batch) {
          const category = item.isCitation ? "citation_same_screen" : "needs_break";
          const detFinal = evaluateAndFinalizePlan(
            item.rowIndex,
            category,
            item.tokens,
            item.isCitation
              ? solveCitationSameScreen(item.tokens, measurer)
              : solveOptimalBreakDeterministic(item.tokens, measurer, item.rowCtx),
            measurer,
            false,
          );
          detByItemId.set(item.id, detFinal);

          const check = validateAiPlanAgainstRedlines(
            item,
            aiMap.get(item.id),
            detFinal,
            measurer,
            langSpec,
          );
          if (check.accepted) {
            results[item.rowIndex] = check.finalized;
            liveAiCache[item.rowIndex] = { srcText: item.srcText, row: check.finalized };
          } else {
            results[item.rowIndex] = detFinal;
            liveAiCache[item.rowIndex] = { srcText: item.srcText, row: detFinal };
            if (primaryCallSucceeded && allowRepair && check.violationReason) {
              repairTargets.push(item);
              repairReasons.set(item.id, check.violationReason);
            }
          }
        }

        // Closed-loop 1-pass targeted AI self-correction for any redline-violating items (cap <= 12 items so we never burn excessive quota)
        if (repairTargets.length > 0 && repairTargets.length <= Math.max(6, Math.ceil(batch.length * 0.35))) {
          diagLog.info(
            "红线回炉",
            `[${logTag}] 第 ${batchNum} 批检测到 ${repairTargets.length} 条触犯字数/虚词红线，启动精准 AI 回炉修正...`,
          );
          try {
            const repairedMap = await callGeminiBatch(
              repairTargets,
              sheet,
              langSpec,
              measurer,
              geminiClient,
              repairReasons,
              options.signal,
            );
            let repairedOkCount = 0;
            for (const rItem of repairTargets) {
              const detFinal = detByItemId.get(rItem.id)!;
              const recheck = validateAiPlanAgainstRedlines(
                rItem,
                repairedMap.get(rItem.id),
                detFinal,
                measurer,
                langSpec,
                true,
              );
              if (recheck.accepted) {
                results[rItem.rowIndex] = recheck.finalized;
                liveAiCache[rItem.rowIndex] = { srcText: rItem.srcText, row: recheck.finalized };
                repairedOkCount += 1;
              }
            }
            diagLog.info(
              "红线回炉",
              `[${logTag}] 第 ${batchNum} 批回炉完成：成功修复 ${repairedOkCount}/${repairTargets.length} 条（其余由本地句法硬规则兜底）`,
            );
          } catch (repErr) {
            diagLog.warn(
              "红线回炉",
              `[${logTag}] 第 ${batchNum} 批回炉请求跳过（已安全采用本地句法硬规则兜底）: ${repErr instanceof Error ? repErr.message : String(repErr)}`,
            );
          }
        }

        completedRows += batch.length;
        const batchElapsedSec = ((Date.now() - tBatch) / 1000).toFixed(1);
        const keyInfo = geminiClient.lastUsedMaskedKey
          ? ` · 密钥 ${geminiClient.lastUsedMaskedKey}`
          : "";
        diagLog.info(
          "AI批次",
          `[${logTag}] ✓ 第 ${batchNum}/${batches.length} 批完成（耗时 ${batchElapsedSec}s${keyInfo} · 进度 ${completedRows}/${totalAiTarget}）`,
        );
        await options.onCheckpoint?.(liveAiCache, completedRows, totalAiTarget);
        options.onProgress?.(
          completedRows,
          totalAiTarget,
          `已完成第 ${batchNum}/${batches.length} 批 (${completedRows}/${totalAiTarget} · 耗时 ${batchElapsedSec}s)...`,
        );
      };

      const workers = Array.from({ length: Math.min(workerCount, batches.length) }, async () => {
        while (!fatalPauseErr) {
          const idx = nextBatchIdx++;
          if (idx >= batches.length) break;
          await runOneBatch(batches[idx], idx);
        }
      });
      await Promise.all(workers);
      if (fatalPauseErr) throw fatalPauseErr;
    }
  }

  const finalSummary = summarizeRun(sheet.sheetName, langSpec, results);
  diagLog.info(
    "断行完成",
    `[${logTag}] 全部完成（总耗时 ${((Date.now() - tStart) / 1000).toFixed(1)}s）：原始 ${finalSummary.totalSourceRows} 行 → 输出 ${finalSummary.totalOutputScreens} 屏（同屏 @ ${finalSummary.sameScreenAtCount} 处，分屏 +${finalSummary.insertedScreenRowsCount} 行，L列待核对 ${finalSummary.reviewCount} 处）`,
  );
  return finalSummary;
}

export function summarizeRun(
  sheetName: string,
  langSpec: LineBreakLanguageSpec,
  results: ProcessedSubtitleRow[],
): SubtitleLineBreakRun {
  let totalOutputScreens = 0;
  let sameScreenAtCount = 0;
  let insertedScreenRowsCount = 0;
  let skippedGreenCount = 0;
  let reviewCount = 0;

  for (const r of results) {
    totalOutputScreens += r.screens.length;
    if (r.screens.length > 1) {
      insertedScreenRowsCount += r.screens.length - 1;
    }
    for (const sc of r.screens) {
      if (sc.hasAt) sameScreenAtCount += 1;
    }
    if (r.status === "skip_green") skippedGreenCount += 1;
    if (
      r.reviewNote ||
      r.status === "review_warning" ||
      r.status === "soft_kept_single"
    ) {
      reviewCount += 1;
    }
  }

  return {
    langSpec,
    sheetName,
    results,
    totalSourceRows: results.length,
    totalOutputScreens,
    sameScreenAtCount,
    insertedScreenRowsCount,
    skippedGreenCount,
    reviewCount,
  };
}
