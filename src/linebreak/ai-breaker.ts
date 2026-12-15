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
  const unitLabel = spec.mode === "char" ? "字符" : "标尺等效单位（46=1倍尺子宽，84=同屏双行上限）";
  return [
    `你是专业的多语种视频字幕断行与分屏专家。当前目标语种：${spec.name}（度量单位：${unitLabel}）。`,
    `每个词前标有 [词序号|从头累计长度]，总词数为 tokens=N（词序号 0 到 N-1）。你只允许返回当前条目「外文分词」的词序号切分方案，绝不修改原文。`,
    `提示词顶部附有「整段连续剧本语境(只读)」，每个条目亦附有「上句语境(只读)」与「下句语境(只读)」，帮助你通盘把握整段叙事逻辑、跨时间轴从句衔接（如上句以动词结尾、本句以 que 开头）及排比句呼吸节奏；切勿将前后句词数混入当前条目！`,
    ``,
    `## 强制两步推理与索引格式铁律（务必按顺序先拆意群、再落标尺！）`,
    `1. **第一步 \`clauseBreaks\`（纯语义意群分解）**：`,
    `   - 先不要去凑字数平分！通读整段剧本与中英参考，找出当前句内所有**语义完整、可自然停顿的意群/分句边界词序号**（例如：主从句交界、并列分句连词前、完整「动+宾」与后置「目的/原因/方式/地点状语」之间、标点之后），按升序填入 \`clauseBreaks\`（若整句极短仅有1个切点则填该切点）。`,
    `2. **第二步A \`screenEnds\`（右开分屏边界数组）**：`,
    `   - 每屏结束位置的【下一个词序号】，最后一屏的结束值**必须等于总词数 N**（绝不能填 N-1）！`,
    `   - 若需拆多屏，跨屏切点必须从 \`clauseBreaks\` 中挑选**最顶层的分句/大意群边界**，确保**每一屏单独拎出来都是一层站得住脚的完整意思**！`,
    `   - 单屏示例（共 12 个词，序号 0..11）：\`screenEnds: [12]\``,
    `   - 两屏示例（第1屏取词 0..5，第2屏取词 6..15，共 16 个词）：\`screenEnds: [6, 16]\``,
    `3. **第二步B \`atSplits\`（全局词序号数组，长度与 screenEnds 一致）**：`,
    `   - 每一屏内部加 @ 的**全局词序号 k**（表示上行为 [屏起点..k-1]，下行为 [k..屏终点-1]），优先对齐该屏内的 \`clauseBreaks\` 意群边界；若该屏总长 ≤ ${measurer.singleLimit} 严禁加 @，填 \`null\`！`,
    `   - 示例：接上例 \`screenEnds: [6, 16]\`，若第1屏长 28 不加 @，第2屏在全局词序号 11 处换行，则 \`atSplits: [null, 11]\`。`,
    ``,
    `## 核心断行与分屏业务规则（严格按《字幕稿制作说明》执行）`,
    `1. **【最高铁律】每一屏、每一行的“意思完整”绝对优先，严禁为凑字数平均而拆碎意群**：`,
    `   - 结合整段剧本与中文/英文参考理解整句逻辑：拆多屏（\`||\`）时，**每一屏本身必须是一层站得住脚的完整意思（完整主从分句、独立并列分句或完整原因/目的结构）**！`,
    `   - **极其鼓励“一屏短单行（25~45字，不加@）+ 另一屏双行（55~88字，内部加1个@）”的自然语义分屏**（例如 \`y que pensara que yo era increíble || por ser capaz de dar seguimiento y apoyar@a unos 60 hermanos y hermanas a la vez.\`），**绝对禁止为了把两屏字数凑平均而跨屏劈开紧密度高的意群**（严禁 \`a la realización || de tu deber\`、\`cada uno de algunos || de esos\`、\`de dar seguimiento || y apoyar\` 这类跨屏腰斩）！`,
    `   - 严禁将冠词、介词、连词（特别是 \`que\` / \`para que\` / \`de que\` / \`sin que\`）、物主形容词、否定词、助动词留在上行末尾或上一屏末尾！`,
    `   - 严禁拆散：专有名词/教会名/栏目名、固定名形搭配、复合动词、介词+宾语、引号内短标题。`,
    `   - 优先在句末标点、分号/冒号/逗号、从句引导词（如 che/perché/quando/se/e/ma/per/que/porque/cuando/pero/para）前、主谓与状语自然停顿处切分。`,
    `2. **严格遵守单行（${measurer.singleLimit}）与同屏双行（${measurer.doubleLimit}）上限，但绝不为凑等长而牺牲意思完整**：`,
    `   - 单行上限 = ${measurer.singleLimit}；同屏双行总上限 = ${measurer.doubleLimit}。`,
    `   - **>${measurer.singleLimit} 逢超必断**：凡单屏长度 > ${measurer.singleLimit}，**默认必须加 1 个 @**（上下行各自优先 ≤ ${measurer.singleLimit}；**绝对不要为了凑 1:1 等长或凑比例而拆破词组**！只要意群完整自然，诸如 \`8@43\` 的句首连接语后断行 \`Por eso,@...\`、\`11@36\` 的谓语与复合介词短语断行 \`y si actúas@de acuerdo con...\`、或 \`40@13\` 的完整动宾与句尾方式状语断行 \`...resistiéndome a Dios@de esa manera\` 均远优于拆碎意群的 25@25！若确因保护不可拆的教会专名/长固定词组导致无法 ≤ ${measurer.singleLimit}，才允许微超至 ${measurer.softNoBreakLimit}）。`,
    `   - **唯一免断特例（${measurer.singleLimit + 1}~${measurer.softNoBreakLimit}）**：仅当总长在 ${measurer.singleLimit + 1}~${measurer.softNoBreakLimit}、句内无标点，且含有引号栏目名/书名或不可拆固定搭配导致加 @ 必拆破专名时，才设 \`atSplits: [null]\`。`,
    `   - **严禁句中句号同屏（禁 .@）**：若句中含有独立句号/问号/叹号构成前后两句完整的话（且非日语句内规范），直接拆成 2 屏，绝不拼成 \`.@\` 同屏！`,
    `3. **分屏（换屏）与防“串句”准则**：`,
    `   - **≤${measurer.doubleLimit} 无标点单句保同屏**：总长 ≤ ${measurer.doubleLimit} 且句中**无任何标点**（无 \`, ; : . ? !\`）的单一主从句，只要存在不串句的 \`≤${measurer.singleLimit} @ ≤${measurer.singleLimit}\` 自然意群切点（如 \`y que era capaz de ayudarlos a resolver@sus nociones y sus dificultades reales.\` 39@39），**一律保持 1 屏双行**，绝不要无故拆成 2 屏！`,
    `   - **逗号后超 ${measurer.singleLimit} 优先在逗号拆 2 屏，严禁跨逗号硬拉主语**：若句首状语/分句逗号后剩余主句超过 ${measurer.singleLimit}（无法在同屏逗号处落 @，例如 \`En nuestro deber, [50字符主句]\`），**直接在该逗号处拆成 2 屏**（\`En nuestro deber, || Dios utiliza diversas situaciones@para revelarnos,\`），**严禁为了塞进 1 屏而跨过逗号把后句主语硬拉到上行末尾**（严禁 \`En nuestro deber, Dios@utiliza...\`）！`,
    `   - **${measurer.earlySplitMin}~${measurer.doubleLimit} 防并列分句跨行“串句”**：当句含两个并列谓语/分句 \`[分句A] + y/ni/pero/; + [分句B]\`，而 \`[分句A]\` 本身已超 ${measurer.singleLimit} 导致同屏加 @ 会把**属于分句A的宾语/介词补语挤到下行与分句B粘连串句**时（例如 \`no quería asignarles ningún recién llegado a los demás\` [54字] + \`ni cultivar más regadores.\`，同屏会造成 \`@a los demás ni cultivar...\` 串句），**必须在 \`|| ni / || y / || pero\` 处拆成 2 屏**，让两层并列意思各居一屏！`,
    `   - **${measurer.doubleLimit + 1}~${measurer.compactSameScreenLimit} 紧凑单句保同屏弹性**：仅当句中无独立句末标点（. ? ! ; :）、无破折号 \`—\` 转折、也**无逗号后明确转折连词**（如 \`, tetapi / , melainkan / , namun / , pero / , sino / , aunque / , but / , yet / , mais / , ma\`），且存在自然意群切点满足 **@前严格 ≤ ${measurer.singleLimit} 且 @后严格 ≤ ${measurer.singleLimit}** 时，才保留 1 屏双行（设 \`screenEnds: [N]\`, \`compactSameScreen: true\`）；若含破折号 \`—\`、转折分句，或留 1 屏会导致任一行 > ${measurer.singleLimit}（如 41@48、39@47），**一律拆成 2 屏**！`,
    `   - **>${measurer.compactSameScreenLimit}（或 >${measurer.doubleLimit} 且无法使上下行均 ≤ ${measurer.singleLimit} / 含清晰分句）必须分屏**：按完整主谓/从句/标点拆成 2 屏（超 ${Math.round(measurer.doubleLimit * 1.65)} 可拆 3 屏）！拆屏后再对 >${measurer.singleLimit} 的那一屏填全局 @ 词序号（自然形成“一屏短单行 + 一屏带@双行”或“两屏皆双行”，严禁为了两屏都不加 @ 而把词组硬劈成两半！）。`,
    `   - **出处行特例（isCitation=true）**：严守“原文一字不改”，书名/诗歌出处行（Subtitle/摘自）一律保持 **1 屏（\`screenEnds: [N]\`）**，优先在**具体篇名之前**加 **1 个 @**（带引号则在篇名开引号前；无引号的多句点格式如 \`de La Palabra, Vol. VII. Sobre la búsqueda de la verdad. Cómo perseguir la verdad (3)\`，必须在总分类句点后、具体篇名前断为 \`...Sobre la búsqueda de la verdad.@Cómo perseguir la verdad (3)\`，绝不要紧贴 \`Vol. VII.\` 后早断！若篇名本身特长超 ~78 字符则在篇名内冒号或大意群处加 @）。`,
    ...(measurer.globalCustomPrompt
      ? [`4. **团队全局补充断行要求（最高优先级执行）**：\n   ${measurer.globalCustomPrompt}`]
      : []),
    ...(spec.customPromptRule
      ? [`5. **${spec.name}专属补充断行要求（最高优先级执行）**：\n   ${spec.customPromptRule}`]
      : []),
    ...(spec.code === "es"
      ? [
          `6. **美西语纯文本终审铁律（无音频假设，100% 对齐人工审校标准）**：`,
          `   - 【严禁行尾/屏尾虚词残留】绝对禁止在 @ 前或屏尾留下连词 \`que\`（正确：\`me di cuenta@de que...\` / \`creer@que...\` / \`sino@para que...\`，严禁 \`de que@...\` / \`creer que@...\` / \`para que@...\`）、介词（\`de, a, en, con, por, para...\`）、冠词/限定词、代词（\`me, te, se, le, lo, nos\`）、否定词 \`no\`、带逗号裸连词（\`y,@ / pero,@ / sino,@\`）或程度副词（\`muy, tan, menos, solo, casi\`）。`,
          `   - 【保护复合结构、共用定语与修饰归属】复合介词（\`a través de, de acuerdo con, en consonancia con, con tal de, a lo largo de, gracias a, pese a, debido a, a pesar de, en lugar de, por encima de, a base de\`）必须在整体之前断行；紧修饰数词的概数词（如 \`aproximadamente 60, alrededor de 60, cerca de 60\`）严禁在数字前断开；紧修饰前接动词的副词短语（如 \`entender aún más@las actitudes...\`）随动词留上行；共用同一后置 \`de...\` 定语的并列短语（如 \`de las ataduras y de las limitaciones de la reputación y del estatus\`）必须在整个并列结构之前分屏（\`...despojado || de las ataduras y de las limitaciones@de la reputación...\`）；保护叠词（\`poco a poco, paso a paso, día a día\`）、\`lo + [Adj/Adv] + que\`、\`cada/una vez que\`、专名 \`La Iglesia de Dios Todopoderoso\`。`,
          `   - 【纯文本分屏与同屏完整度准则】`,
          `     (1) **85~89 字符一口气单句优先保 1 屏双行**：若整句无独立句末标点且无 \`, pero / , sino / , aunque\` 大转折，只要存在自然语义切点使 **@前 ≤ 46 且 @后 ≤ 46**（如 \`44@43\`、\`41@43\`），**一律保留 1 屏双行把完整意思一次说完**（设 \`screenEnds: [N], compactSameScreen: true\`），绝不要拆成两屏单行！`,
          `     (2) **80~84 字符大逗号分句**：仅当逗号一侧 >49 导致无法在逗号处落同屏 @ 时，才在该逗号处拆 2 屏。`,
          `     (3) **>89 字符多屏切分**：跨屏点（\`||\`）必须选在最顶层的分句/逻辑转折/目的原因介词短语（如 \`|| pero...\`, \`|| y...\`, \`|| por ser capaz de...\`, \`|| para que...\`, \`|| a la realización de...\`）之前，且任何 >46 的子屏内部都必须填好 @ 词序号（严禁留下 47~49 字符未加 @ 的子屏，也严禁撕出一个 ≤24 字符的 \`|| que Dios desea.\` 碎片限定定语从句）！`,
          `   - 【完整宾语 NP 高于句尾状语 PP】正确：\`y poner los intereses de la casa de Dios@en primer lugar.\` | 错误：\`los intereses@de la casa de Dios...\``,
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
  for (let sIdx = 0; sIdx < rawScreens.length; sIdx += 1) {
    const sc = measurer.analyzeScreen(rawScreens[sIdx]);
    if (!sc.hasAt && sc.measuredTotal > (isMulti ? measurer.singleLimit : measurer.softNoBreakLimit)) {
      return {
        accepted: false,
        finalized: detFinal,
        violationReason: `第 ${sIdx + 1} 屏长度为 ${sc.measuredTotal} 且未填 @（上限 ${isMulti ? measurer.singleLimit : measurer.softNoBreakLimit}），必须在该屏完整意群处加 @ 或重新调整分屏点（上次方案：${rawScreens.join(" || ")}）。`,
      };
    }
    if (sc.hasAt) {
      const b = sc.measuredBeforeAt ?? 0;
      const a = sc.measuredAfterAt ?? 0;
      const effectiveCap = isRepairConfirmation ? measurer.softNoBreakLimit : measurer.singleLimit;
      if (b > measurer.softNoBreakLimit || a > measurer.softNoBreakLimit) {
        return {
          accepted: false,
          finalized: detFinal,
          violationReason: `第 ${sIdx + 1} 屏换行后上下行长度为 ${b}@${a}，超过硬软上限 ${measurer.softNoBreakLimit}；请调整 @ 位置或拆为多屏（上次方案：${rawScreens.join(" || ")}）。`,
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
          violationReason: `该句总长 ${sc.measuredTotal} 已超同屏双行上限 ${measurer.doubleLimit}，且同屏切分 ${b}@${a} 存在超过 ${measurer.singleLimit} 的单行，不符合紧凑保同屏条件（双行均须严格 ≤ ${measurer.singleLimit}）；请按完整分句拆为 2 屏！`,
        };
      }
      if (b > effectiveCap || a > effectiveCap) {
        // Check if ANY safe grammatical <= singleLimit split exists on this segment; if only 47..49 proper-noun cushion exists, accept right away!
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
            (cm.measuredAfterAt ?? 999) <= measurer.singleLimit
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
            violationReason: `第 ${sIdx + 1} 屏换行后长度为 ${b}@${a} 微超单行上限 ${measurer.singleLimit}；除非是为了保护不可拆的教会专名/固定专名，否则请优先调整到上下行均 ≤ ${measurer.singleLimit}（允许 11@36 等非对称意群比例）或拆为多屏（上次方案：${rawScreens.join(" || ")}）。`,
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

  const brokeSoftSingle48 =
    detFinal.status === "soft_kept_single" &&
    item.totalMeasured <= measurer.singleLimit + 2 &&
    rawScreens.length === 1 &&
    rawScreens[0].includes("@");
  if (brokeSoftSingle48) {
    return {
      accepted: false,
      finalized: detFinal,
      violationReason: `该句总长仅 ${item.totalMeasured} 且含不可拆专名/紧凑词组，应保持单行不断（atSplits: [null]）。`,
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

  for (const row of sheet.rows) {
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
