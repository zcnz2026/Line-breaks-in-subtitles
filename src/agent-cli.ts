import * as fs from "node:fs";
import * as path from "node:path";
import { buildAgentReviewedRun, exportAgentReviewTasks, type AgentReviewOverride } from "./linebreak/agent-review";
import { resolveLineBreakSpec } from "./linebreak/presets";
import { parseCsvToSubtitleWorkbook, parseXlsxToSubtitleWorkbook } from "./linebreak/xlsx-reader";
import { buildLineBreakResultXlsx } from "./linebreak/xlsx-writer";
import { colLetterToIndex } from "./types/col-utils";

function parseArgs(argv: string[]) {
  const mode = argv[2];
  const inputPath = argv[3];
  let lang = "es";
  let col: string | undefined;
  let outPath = "";
  let overridesPath = "";
  let exportMode: "all" | "ambiguous" = "ambiguous";

  for (let i = 4; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--lang" && argv[i + 1]) lang = argv[++i];
    else if (a === "--col" && argv[i + 1]) col = argv[++i];
    else if (a === "--out" && argv[i + 1]) outPath = argv[++i];
    else if (a === "--overrides" && argv[i + 1]) overridesPath = argv[++i];
    else if (a === "--mode" && (argv[i + 1] === "all" || argv[i + 1] === "ambiguous")) exportMode = argv[++i] as "all" | "ambiguous";
  }
  return { mode, inputPath, lang, col, outPath, overridesPath, exportMode };
}

async function main() {
  const { mode, inputPath, lang, col, outPath, overridesPath, exportMode } = parseArgs(process.argv);
  if (!mode || !inputPath) {
    console.error("Usage: tsx src/agent-cli.ts <export|apply> <input.csv|xlsx> --lang <code> --col <col> --out <out> [--mode ambiguous|all] [--overrides <json>]");
    process.exit(1);
  }

  const absInput = path.resolve(inputPath);
  const ext = path.extname(absInput).toLowerCase();
  const baseName = path.basename(absInput);
  const workbook =
    ext === ".csv"
      ? parseCsvToSubtitleWorkbook(fs.readFileSync(absInput, "utf8"), baseName)
      : await parseXlsxToSubtitleWorkbook(new Uint8Array(fs.readFileSync(absInput)), baseName);
  const sheet = workbook.sheets[workbook.activeSheetName];
  if (!sheet) {
    console.error("No active sheet found.");
    process.exit(1);
  }
  if (col) {
    sheet.columnMap.targetCol = colLetterToIndex(col, sheet.columnMap.targetCol);
  }

  const spec = resolveLineBreakSpec(lang);

  if (mode === "export") {
    const tasks = exportAgentReviewTasks(sheet, spec, { mode: exportMode });
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(tasks, null, 2), "utf8");
    console.log(`Exported ${tasks.length} breakable rows (mode=${exportMode}) -> ${outPath}`);
  } else if (mode === "apply") {
    const overrides: AgentReviewOverride[] = JSON.parse(fs.readFileSync(path.resolve(overridesPath), "utf8"));
    const { run, appliedCount, rejectedCount } = buildAgentReviewedRun(sheet, spec, overrides);
    const xlsxBuf = buildLineBreakResultXlsx(sheet, run);
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), xlsxBuf);
    console.log(
      `Applied Agent overrides: ${appliedCount} applied, ${rejectedCount} rejected (fallback Scheme B). Total screens=${run.totalOutputScreens} -> ${outPath}`,
    );
  } else {
    console.error(`Unknown mode: ${mode}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
