/**
 * Utility script to scan `docs/字幕断行规范/` character-mode `.docx` files and
 * `字幕稿制作说明文档 - 各语种情况.csv` (explicitly skipping `mode === "ruler"` languages)
 * and print a structured audit summary of quote rules, dash rules, and regex snippets.
 *
 * Run via: npx tsx scripts/extract-regex-profiles.ts
 */
import fs from "node:fs";
import path from "node:path";
import { parseCsvToGrid } from "../src/engine/csv-sheet";
import { LINEBREAK_LANGUAGE_SPECS } from "../src/linebreak/presets";
import { unzipXlsxXmlEntries } from "../src/linebreak/xlsx-reader";

const DOCS_DIR = path.resolve(process.cwd(), "docs/字幕断行规范");
const CSV_PATH = path.join(DOCS_DIR, "字幕稿制作说明文档 - 各语种情况.csv");

async function extractDocxParagraphs(filePath: string): Promise<string[]> {
  const bytes = new Uint8Array(fs.readFileSync(filePath));
  const entries = await unzipXlsxXmlEntries(bytes);
  const docXml = entries.get("word/document.xml") ?? "";
  const pMatches = docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [];
  const out: string[] = [];
  for (const pXml of pMatches) {
    const tNodes = pXml.match(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g) ?? [];
    const text = tNodes
      .map((t) =>
        t
          .replace(/^<w:t(?:\s[^>]*)?>/, "")
          .replace(/<\/w:t>$/, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, "&"),
      )
      .join("")
      .trim();
    if (text) out.push(text);
  }
  return out;
}

async function main(): Promise<void> {
  const charSpecs = LINEBREAK_LANGUAGE_SPECS.filter((s) => s.mode === "char");
  const rulerSpecs = LINEBREAK_LANGUAGE_SPECS.filter((s) => s.mode === "ruler");

  console.log(
    `[extract-regex-profiles] Char-mode specs: ${charSpecs.length}, Deferred ruler-mode specs: ${rulerSpecs.length}`,
  );

  if (fs.existsSync(CSV_PATH)) {
    const csvGrid = parseCsvToGrid(fs.readFileSync(CSV_PATH, "utf-8"));
    console.log(`[extract-regex-profiles] Loaded 各语种情况.csv rows: ${csvGrid.length}`);
  }

  const files = fs.existsSync(DOCS_DIR)
    ? fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith(".docx"))
    : [];

  for (const spec of charSpecs) {
    const matchFile = files.find((f) =>
      [spec.name, ...spec.aliases].some((alias) => alias.length >= 2 && f.toLowerCase().includes(alias.toLowerCase())),
    );
    if (!matchFile) {
      console.log(`  - ${spec.code} (${spec.name}): no matching .docx`);
      continue;
    }
    const paras = await extractDocxParagraphs(path.join(DOCS_DIR, matchFile));
    const regexHits = paras.filter((p) => /\[[^\]]{2,}\]/.test(p) && p.length < 180);
    console.log(
      `  - ${spec.code} (${spec.name}): ${matchFile} -> ${paras.length} paras, ${regexHits.length} regex-like rules`,
    );
  }
}

void main();
