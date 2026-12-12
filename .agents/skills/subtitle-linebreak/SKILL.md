---
name: subtitle-linebreak
description: 使用本项目的断行与分屏引擎对多语种（印尼语、意语、西语、法语、英语、泰语等 38 个语种代码）字幕 CSV/XLSX 文件执行自动断行、Agent 语义精修、分屏拆行、公式与 L 列复核备注导出。当用户要求“断行”、“字幕断行”、“处理某列字幕”或检查断行规范时使用此技能。
---

# 多语种字幕断行工作流

## 1. 核心架构（方案 B 本地句法 + 方案 A Agent 语义精修）
- **引擎唯一出口**：所有导出均经由 `src/linebreak/`（`npm run break` 或 `npm run agent:apply`），生成标准分屏拆行、`H/I/J` 长度公式列及 `L` 列复核备注。
- **语系严格隔离**：38 个语种代码在 `src/linebreak/language-profiles.ts` 中按 18 个语系独立维护虚词、后置介词与从句边界；度量上限见 `src/linebreak/presets.ts`，团队规范见 `docs/字幕断行规范/`。
- **`GEMINI_API_KEY` 仅作可选批处理配置**：若 `.env` 未配置 `GEMINI_API_KEY`，直接由 **Agent 自身（及并行子代理）承担方案 A 语义精修**，无需向用户索要 Key。

## 2. 标准执行步骤

### 第一步：核对表头、目标列与语种
读取输入 CSV/XLSX 前 5 行，确认：
1. **目标字幕列字母**（如 `G`、`I`），通过 `--col <列字母>` 显式指定。
2. **语种代码**（`--lang`）：如美西语 `es`、印尼语 `id`、意语 `it`、法语 `fr`、英语 `en`、泰语 `th`、韩语 `ko` 等。
- **完成判据**：明确写出 `--lang` 与 `--col` 参数值，确认非标准表头未被误映射。

### 第二步：导出本地句法初稿与待审长句
- **无 `GEMINI_API_KEY`（默认标准路径 — Agent 亲自精修）**：
  ```powershell
  npm run agent:export -- "<输入文件>" --lang <语种代码> --col <列字母> --out "<scratch目录>/tasks.json"
  ```
- **已配 `GEMINI_API_KEY` 且用户指定跑批（可选路径）**：
  ```powershell
  npm run break -- "<输入文件>" --lang <语种代码> --col <列字母> --ai --out "<输出.xlsx>"
  ```
- **完成判据**：`tasks.json` 成功生成（含每条长句的 `durationSec`、`chinese`、`english`、`schemeBScreens` 及 `candidates`）。

### 第三步：Agent 逐条语义精修（顶替外部 API Key）
将 `tasks.json`（若超 80 条则按 60~80 条分片交给并行子代理）逐条对照 `chinese`、`english` 与 `durationSec` 审校 `schemeBScreens`：
- **保持合规初稿不动**：凡上下行均 `≤ singleMax`、意群完整且节奏自然的条目不作改动。
- **精准修正高价值语义偏差**：
  1. 句首短逗号（`≤17` 字符）导致下半行超尺（`47~49`）时，将 `@` 移至动词短语后使上下行均 `≤ singleMax` 且均衡。
  2. 保护并列名词/形容词短语（`A y B`、`A, B y C`）与 `[动词 + 方式副词]` 一体，切分点置于整个并列块之前。
  3. 双屏宾语从句句型（如西语 `decían que`、`espero que`）优先在 `que`（或主从逗号）处换屏，使从句完整留在下一屏；名词性关系从句 `lo que + 动词` 在 `lo que` 前切分。
  4. 结合 `durationSec` 与中文逗号校准单双屏：慢速多句读（`≥4.8s` 含从句逗号）顺逗号拆 2 屏；快速无标点紧凑单句（`<4.8s` 且上下行可 `≤ singleMax`）合并为 1 屏双行；独立两句话（`≥3.8s` 句号分隔）拆为 2 屏消除 `.@`。
- 将修正项写为 `[{"rowIndex": <number>, "screens": ["...", ...]}]`，调用引擎安全校验并导出 `.xlsx`：
  ```powershell
  npm run agent:apply -- "<输入文件>" --lang <语种代码> --col <列字母> --overrides "<scratch目录>/overrides.json" --out "<输出.xlsx>"
  ```
- **完成判据**：`agent:apply` 成功输出 `.xlsx`（任何字符不匹配或行末留虚词的覆盖项会被校验器自动拦截回退）。

### 第四步：终审自检
核对汇总日志与 `L` 列复核备注：
- 每屏最多 `1` 个 `@`；`Title` / `Caption` 保持原样未断；`Subtitle`（`摘自`）保持单屏 + `1` 个 `@`；无同屏 `.@` 残留或行尾孤立前置虚词。
