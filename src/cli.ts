import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_GEMINI_MODEL_ID,
  DEFAULT_GEMINI_THINKING_LEVEL,
  GeminiPoolClient,
} from "./ai/gemini-client";
import {
  getUsageOverviewSummaries,
  registerTokenUsageDiskSink,
  type TokenUsageLedgerData,
} from "./ai/token-usage-ledger";
import { runSubtitleLineBreakPipeline } from "./linebreak/ai-breaker";
import { detectLanguageSpecFromText, resolveLineBreakSpec } from "./linebreak/presets";
import {
  parseCsvToSubtitleWorkbook,
  parseXlsxToSubtitleWorkbook,
} from "./linebreak/xlsx-reader";
import { buildLineBreakResultXlsx } from "./linebreak/xlsx-writer";
import { colLetterToIndex } from "./types/col-utils";
import type { AiProviderMode, GeminiModelId, GeminiThinkingLevel } from "./types/config";

function loadDotEnvIfPresent(): void {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

interface CliOptions {
  inputPath: string;
  langCode?: string;
  colLetter?: string;
  sheetName?: string;
  outPath?: string;
  useAi: boolean;
  providerMode?: AiProviderMode;
  baseUrl?: string;
  apiKeys?: string[];
  model?: string;
  thinkingLevel?: GeminiThinkingLevel;
}

function parseArgs(argv: string[]): CliOptions {
  let inputPath = "";
  let langCode: string | undefined;
  let colLetter: string | undefined;
  let sheetName: string | undefined;
  let outPath: string | undefined;
  let useAi = false;
  let providerMode: AiProviderMode | undefined;
  let baseUrl: string | undefined;
  let apiKeys: string[] | undefined;
  let model: string | undefined;
  let thinkingLevel: GeminiThinkingLevel | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lang" && argv[i + 1]) {
      langCode = argv[++i];
    } else if (arg === "--col" && argv[i + 1]) {
      colLetter = argv[++i];
    } else if (arg === "--sheet" && argv[i + 1]) {
      sheetName = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg === "--provider" && argv[i + 1]) {
      const p = argv[++i].trim().toLowerCase();
      if (p === "openai" || p === "openai_compatible") providerMode = "openai_compatible";
      else if (p === "gemini-proxy" || p === "gemini_custom_url") providerMode = "gemini_custom_url";
      else providerMode = "gemini_official";
    } else if (arg === "--base-url" && argv[i + 1]) {
      baseUrl = argv[++i].trim();
    } else if (arg === "--key" && argv[i + 1]) {
      apiKeys = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i];
    } else if (arg === "--thinking" && argv[i + 1]) {
      const lv = argv[++i].trim().toLowerCase();
      if (lv === "xhigh" || lv === "high" || lv === "medium" || lv === "low") {
        thinkingLevel = lv;
      }
    } else if (arg === "--ai") {
      useAi = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`用法: npm run break -- <input.csv|input.xlsx> [选项]

选项:
  --lang <code>       语种代码（如 id, it, es, fr, en, th, ko）
  --col <letter>      显式指定目标字幕列（如 G, I）
  --sheet <name>      指定 Excel 工作表名
  --out <path>        输出 .xlsx 路径（默认在同目录生成 *_断行.xlsx）
  --ai                启用 AI 语义断行（支持 Google 官方 / 本地部署 / 自定义 API）
  --provider <mode>   接口类型 gemini | openai | gemini-proxy（默认 gemini）
  --base-url <url>    自行设置接口地址（如 http://127.0.0.1:11434/v1）
  --key <keys>        传入 API Key（多个以逗号分隔；本地免密部署可不填）
  --model <name>      指定模型 ID（默认 ${DEFAULT_GEMINI_MODEL_ID}）
  --thinking <lv>     思考等级 high|xhigh|medium|low（默认 ${DEFAULT_GEMINI_THINKING_LEVEL}）`);
      process.exit(0);
    } else if (!arg.startsWith("-") && !inputPath) {
      inputPath = arg;
    }
  }

  if (!inputPath) {
    console.error("错误：请提供输入的 .csv 或 .xlsx 文件路径。运行 --help 查看用法。");
    process.exit(1);
  }
  return {
    inputPath,
    langCode,
    colLetter,
    sheetName,
    outPath,
    useAi,
    providerMode,
    baseUrl,
    apiKeys,
    model,
    thinkingLevel,
  };
}

function installCliDiskTokenSink(): string {
  const baseDir = process.env.WORKBENCH_USER_DATA_DIR
    ? path.resolve(process.env.WORKBENCH_USER_DATA_DIR)
    : process.platform === "win32" && process.env.APPDATA
      ? path.join(process.env.APPDATA, "subtitle-linebreak")
      : process.platform === "darwin" && process.env.HOME
        ? path.join(process.env.HOME, "Library", "Application Support", "subtitle-linebreak")
        : process.cwd();
  const filePath = path.join(baseDir, "usage-stats.json");
  registerTokenUsageDiskSink(async (d) => {
    fs.mkdirSync(baseDir, { recursive: true });
    let ledger: TokenUsageLedgerData = {
      version: 1,
      currency: "$",
      pricingByModel: {},
      buckets: {},
    };
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<TokenUsageLedgerData>;
        if (parsed && typeof parsed === "object") {
          ledger = {
            version: 1,
            currency: parsed.currency === "¥" ? "¥" : "$",
            pricingByModel: parsed.pricingByModel ?? {},
            buckets: parsed.buckets ?? {},
          };
        }
      } catch {
        // start fresh if malformed
      }
    }
    const key = `${d.date}::${d.providerMode}::${d.model}`;
    const prev = ledger.buckets[key] ?? {
      date: d.date,
      providerMode: d.providerMode,
      model: d.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 0,
      estimatedCalls: 0,
      updatedAt: 0,
    };
    ledger.buckets[key] = {
      date: d.date,
      providerMode: d.providerMode,
      model: d.model,
      calls: prev.calls + d.calls,
      inputTokens: prev.inputTokens + d.inputTokens,
      outputTokens: prev.outputTokens + d.outputTokens,
      thoughtTokens: prev.thoughtTokens + d.thoughtTokens,
      cachedInputTokens: prev.cachedInputTokens + d.cachedInputTokens,
      totalTokens: prev.totalTokens + d.totalTokens,
      estimatedCalls: prev.estimatedCalls + d.estimatedCalls,
      updatedAt: Date.now(),
    };
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
    return { ...ledger, storagePath: filePath };
  });
  return filePath;
}

async function main() {
  loadDotEnvIfPresent();
  const opts = parseArgs(process.argv.slice(2));
  const usageFilePath = opts.useAi ? installCliDiskTokenSink() : "";
  const absInput = path.resolve(opts.inputPath);
  if (!fs.existsSync(absInput)) {
    console.error(`错误：找不到输入文件 ${absInput}`);
    process.exit(1);
  }

  const ext = path.extname(absInput).toLowerCase();
  const baseName = path.basename(absInput);
  const workbook =
    ext === ".csv"
      ? parseCsvToSubtitleWorkbook(fs.readFileSync(absInput, "utf8"), baseName)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(absInput)), baseName);

  const targetSheetName = opts.sheetName && workbook.sheets[opts.sheetName] ? opts.sheetName : workbook.activeSheetName;
  const sheet = workbook.sheets[targetSheetName];
  if (!sheet) {
    console.error(`错误：无法读取工作表 "${targetSheetName}"`);
    process.exit(1);
  }

  if (opts.colLetter) {
    sheet.columnMap.targetCol = colLetterToIndex(opts.colLetter, sheet.columnMap.targetCol);
  }

  const headerRow = sheet.headerRows[sheet.headerRows.length - 1] ?? [];
  const targetHeader = headerRow[sheet.columnMap.targetCol] ?? "";
  const detectedLang =
    opts.langCode ??
    detectLanguageSpecFromText(targetHeader)?.code ??
    detectLanguageSpecFromText(sheet.sheetName)?.code ??
    detectLanguageSpecFromText(baseName)?.code ??
    "id";

  const spec = resolveLineBreakSpec(detectedLang);

  let gemini: GeminiPoolClient | undefined;
  if (opts.useAi) {
    const resolvedBaseUrl =
      opts.baseUrl || process.env.CUSTOM_API_BASE_URL || process.env.OPENAI_BASE_URL || "";
    const resolvedProvider: AiProviderMode =
      opts.providerMode ?? (resolvedBaseUrl ? "openai_compatible" : "gemini_official");
    const rawEnvKey =
      resolvedProvider === "openai_compatible"
        ? process.env.CUSTOM_API_KEY || process.env.OPENAI_API_KEY || ""
        : process.env.GEMINI_API_KEY || "";
    const envKeys = rawEnvKey
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const keys = opts.apiKeys?.length ? opts.apiKeys : envKeys;
    if (!keys.length && resolvedProvider !== "openai_compatible") {
      console.error("错误：启用了 --ai，但未提供 GEMINI_API_KEY（可在 .env 中配置或使用 --key，或改用 --provider openai 连接本地模型）。");
      process.exit(1);
    }
    if (resolvedProvider !== "gemini_official" && !resolvedBaseUrl) {
      console.error("错误：自定义接口模式请通过 --base-url 提供接口地址（如 http://127.0.0.1:11434/v1）。");
      process.exit(1);
    }
    const modelId = (opts.model ||
      process.env.CUSTOM_API_MODEL ||
      process.env.GEMINI_MODEL ||
      DEFAULT_GEMINI_MODEL_ID) as GeminiModelId;
    gemini = new GeminiPoolClient({
      providerMode: resolvedProvider,
      customBaseUrl: resolvedBaseUrl || undefined,
      apiKeys: keys,
      model: modelId,
      thinkingLevel: opts.thinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL,
      rotation: "round_robin",
    });
  }

  console.log(`正在处理: ${baseName}`);
  console.log(`  工作表: ${sheet.sheetName} | 目标列索引: ${sheet.columnMap.targetCol} (${targetHeader || "未命名"}) | 语种: ${spec.name} (${spec.code}) | AI模式: ${opts.useAi ? "开启" : "关闭(本地引擎)"}`);

  const run = await runSubtitleLineBreakPipeline(sheet, spec, {
    useAi: opts.useAi,
    gemini,
    aiBatchConcurrency: gemini?.recommendedConcurrency,
    onProgress: (_done, _total, text) => {
      if (text) console.log(`  ${text}`);
    },
  });

  const outBytes = buildLineBreakResultXlsx(sheet, run);
  const defaultOut = absInput.replace(/\.(csv|xlsx)$/i, "") + "_断行.xlsx";
  const absOut = path.resolve(opts.outPath || defaultOut);
  fs.writeFileSync(absOut, outBytes);

  console.log("处理完成！");
  console.log(`  输入行数: ${run.totalSourceRows} | 输出总屏数: ${run.totalOutputScreens} | 分屏新增行: ${run.insertedScreenRowsCount} | 屏内@数: ${run.sameScreenAtCount} | 需复核: ${run.reviewCount}`);
  if (opts.useAi) {
    const ov = getUsageOverviewSummaries();
    console.log(`  本次会话累计: ${ov.today.calls} 次请求 | 输入 ${ov.today.inputTokens} tok | 输出(含思考) ${ov.today.outputTokens} tok | 已持久写入 ${usageFilePath}`);
  }
  console.log(`  输出文件: ${absOut}`);
}

main().catch((err) => {
  console.error("执行失败:", err);
  process.exit(1);
});
