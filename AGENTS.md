# AGENTS.md — 多语种字幕断行独立项目

本项目是从 `整理组/text-organization` 独立抽离的**多语种视频字幕断行与分屏工具**。

## 目录结构
- `src/linebreak/`：核心断行引擎（37 语种规格 `presets.ts`、测量器 `measurer.ts`、分词器 `tokenizer.ts`、规则校验与确定性引擎 `validator.ts`、AI 批量引擎 `ai-breaker.ts`、XLSX/CSV 读写与导出 `xlsx-reader.ts` / `xlsx-writer.ts`、Google Sheets IO `google-sheet-io.ts` / `batch-master.ts`）
- `src/cli.ts`：命令行入口（支持 `.csv` / `.xlsx`、显式 `--col`、`--lang`、`--ai`）
- `src/ai/`：Gemini API Key 池与结构化 JSON 客户端
- `src/engine/csv-sheet.ts`：CSV 二维表解析器
- `tests/linebreak.test.ts`：核心单元测试套件（14 个用例）
- `docs/字幕断行规范/`：团队《字幕稿制作说明文档》及 30+ 语种标点/注意事项原档

## 常用开发与验证命令
- 类型检查：`npm run typecheck`（`tsc --noEmit`）
- 运行测试：`npm test`（`vitest run`）
- 执行断行：`npm run break -- "<输入文件.csv|xlsx>" --lang <语种代码> --col <目标列字母>`

## 核心业务铁律（对齐团队定稿）
1. **必须使用本项目引擎**：任何字幕断行任务均应直接调用 `src/linebreak/` 引擎或 `npm run break`，禁止手写临时脚本把超长句用多个 `@` 塞在同一格里。
2. **显式确认列映射**：非标准表头（如 `1020 通读定稿`）容易被自动映射到错误列，执行前务必核对前几行表头并用 `--col` 显式指定目标列。
3. **单屏最多 1 个 `@`，超长必须分屏拆行**：
   - `≤ 46`（英文 `51`、日语 `22` 等依 `presets.ts`）不加 `@`。
   - `47~49` 若句中无标点且加 `@` 会拆碎专名，允许软保留不断行。
   - `85~91` 紧凑单句且无独立句末标点时，优先保同屏双行（1 个 `@`）。
   - 超过同屏上限或含多个独立句子（避免 `.@` 同屏）时，自动拆分成多条独立行，每屏内部最多 1 个 `@`。
   - `Subtitle`（`摘自` 出处行）保持单屏 + 1 个 `@`。
4. **语意优先**：开启 `--ai` 时结合中文/英文参考列理解语意；离线模式下应关注 L 列复核提示及介词/量词留在行尾的情况。
