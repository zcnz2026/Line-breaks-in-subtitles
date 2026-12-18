import { sanitizeHttpUrl } from "../google/url-parser";
import { getActiveLineBreakSpecs, resolveLineBreakSpec } from "../linebreak/presets";
import { colIndexToLetters } from "../linebreak/xlsx-writer";
import { resolveQaAiBatchSize } from "../qa/ai-reviewer";
import { resolveQaRegexProfile } from "../qa/regex-profiles";
import { getPinyinStrategyForLang } from "../qa/transliterator";
import type { QaOptions } from "../qa/types";
import { icons } from "./icons";
import { countEnabledBaselineQaRules } from "./qa-rules-dialog";
import {
  getActiveAiSummaryBadge,
  isActiveAiConfigured,
  notifyStateChanged,
  type QaWorkMode,
  store,
} from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface QaPanelActions {
  onLoadGoogleSheet: () => void;
  onImportFile: (file: File) => void;
  onSwitchSheet: (name: string) => void;
  onSendFromLineBreak: () => void;
  onLoadOriginalGoogle: () => void;
  onImportOriginalFile: (file: File) => void;
  onClearOriginal: () => void;
  onRunQa: () => void;
  onPauseQa: () => void;
  onSyncGoogleSheet: () => void;
  onExportXlsx: () => void;
  onLoadBatchMaster: () => void;
  onImportBatchMasterFile: (file: File) => void;
  onRunBatchAll: (autoWrite: boolean) => void;
  onOpenGeminiDialog: () => void;
  onOpenQaRulesDialog: () => void;
}

export function renderQaPanel(container: HTMLElement, actions: QaPanelActions): void {
  const qa = store.qa;
  const opts = qa.options;
  const isBatch = qa.mode === "batch";
  const wb = qa.workbook;
  const activeSheet = wb ? wb.sheets[wb.activeSheetName] : null;
  const spec = resolveLineBreakSpec(qa.langCode);
  const regexProf = resolveQaRegexProfile(spec);
  const pinyinStrat = getPinyinStrategyForLang(spec.code);
  const aiReady = isActiveAiConfigured();
  const busy = store.busy;
  const baselineCounts = countEnabledBaselineQaRules(opts);
  const hasLbWorkbook = Boolean(store.lineBreak.workbook);

  const modeSwitcherHtml = `
    <div class="segmented-group" role="group" aria-label="字幕检查工作模式" style="inline-size:100%;display:grid;grid-template-columns:1fr 1fr">
      <button type="button" class="seg-option" data-qa-mode="single" aria-pressed="${!isBatch}" ${busy ? "disabled" : ""}>单稿检查</button>
      <button type="button" class="seg-option" data-qa-mode="batch" aria-pressed="${isBatch}" ${busy ? "disabled" : ""}>批量检查</button>
    </div>
  `;

  const pinyinBadge =
    pinyinStrat === "local"
      ? `<span class="settings-status-pill pill-ok qa-mini-pill">离线音译</span>`
      : pinyinStrat === "ai"
        ? `<span class="settings-status-pill pill-info qa-mini-pill">Gemini转写</span>`
        : `<span class="settings-status-pill pill-muted qa-mini-pill">拉丁语无需</span>`;

  const activeQaBatchSize = resolveQaAiBatchSize({
    model: store.aiProviderMode === "gemini_official" ? store.geminiModel : store.customApiModel,
    thinkingLevel: store.geminiThinkingLevel,
    providerMode: store.aiProviderMode,
    customBatchSize: store.customApiBatchSize,
    keyCount: store.aiProviderMode === "gemini_official" ? store.geminiSummary.count : store.customApiKeySummary.count,
    hasAnyPaidKey: store.geminiPaidUnlimited,
    combinedMode: Boolean(opts.runAiPart1LineBreak && opts.runAiPart2Translation),
  });
  const estimatedAiCalls =
    !isBatch && activeSheet && (opts.runAiPart1LineBreak || opts.runAiPart2Translation)
      ? Math.max(1, Math.ceil(activeSheet.rows.length / activeQaBatchSize))
      : 0;
  const aiStatusText = aiReady
    ? estimatedAiCalls > 0
      ? `AI 已就绪 (${getActiveAiSummaryBadge()}) · 本稿预计 ${estimatedAiCalls} 次请求（每 ${activeQaBatchSize} 屏 · 流式保活 · 超时自动拆半）`
      : `AI 已就绪 (${getActiveAiSummaryBadge()})`
    : "未配置 AI 密钥（纯规则项可正常离线运行）";

  // High-frequency options only (18 baseline rules live cleanly inside the "检查项设置" dialog!)
  const quickOptionsHtml = `
    <section class="rail-section">
      <div class="field-label-row">
        <h2 class="section-heading">常用检查与辅助选项</h2>
        <button type="button" id="btn-qa-open-rules" class="seg-option" title="管理 18 项默认全开的基础规则（硬规则、样式、数字排重、字符型正则等）">
          检查项设置 (${baselineCounts.enabled}/${baselineCounts.total})
        </button>
      </div>

      ${
        !isBatch
          ? `
        <div class="field-group">
          <label class="field-label" for="qa-lang-select">目标语种（自动匹配标尺、泰语特例与正则）</label>
          <select id="qa-lang-select" class="select-input" ${busy ? "disabled" : ""}>
            ${renderGroupedLangOptions(qa.langCode)}
          </select>
          <span class="field-hint">
            ${
              regexProf.deferredRulerLang
                ? `${esc(spec.name)}为尺子语系：标点正则自动跳过，硬规则/样式/完整性/AI 正常生效`
                : `${esc(spec.name)}（单行 ≤${spec.singleMax}）：${esc(regexProf.notes || "基础硬规则 + 样式 + 正则已全自动适配")}`
            }
          </span>
        </div>`
          : `<span class="field-hint">批量模式将按每行稿件自动识别语种，并自动适配对应标尺与检查规则。</span>`
      }

      <div class="qa-quick-toggles">
        <label class="qa-check-row">
          <input type="checkbox" data-qa-opt="runAiPart1LineBreak" ${opts.runAiPart1LineBreak ? "checked" : ""} ${busy ? "disabled" : ""} />
          <span class="qa-check-label">AI 断行与跨屏语义审核（不改原文）</span>
          <span class="settings-status-pill pill-info qa-mini-pill">AI</span>
        </label>
        <label class="qa-check-row">
          <input type="checkbox" data-qa-opt="runAiPart2Translation" ${opts.runAiPart2Translation ? "checked" : ""} ${busy ? "disabled" : ""} />
          <span class="qa-check-label">AI 漏标点 / 大小写 / 致命错漏译</span>
          <span class="settings-status-pill pill-info qa-mini-pill">AI</span>
        </label>
        <label class="qa-check-row">
          <input type="checkbox" data-qa-opt="generatePinyinCol" ${opts.generatePinyinCol ? "checked" : ""} ${busy ? "disabled" : ""} />
          <span class="qa-check-label">左侧生成非拉丁逐行拼音列</span>
          ${pinyinBadge}
        </label>
        <label class="qa-check-row">
          <input type="checkbox" data-qa-opt="insertBackTranslateCol" ${opts.insertBackTranslateCol ? "checked" : ""} ${busy ? "disabled" : ""} />
          <span class="qa-check-label">左侧插入谷歌反翻译列</span>
          ${
            opts.insertBackTranslateCol
              ? `<select id="qa-bt-target" class="select-input select-compact" style="inline-size:auto;padding:0.15rem 0.35rem" ${busy ? "disabled" : ""}>
                  <option value="ZH" ${opts.backTranslateTarget === "ZH" ? "selected" : ""}>中文</option>
                  <option value="EN" ${opts.backTranslateTarget === "EN" ? "selected" : ""}>英文</option>
                </select>`
              : `<span class="settings-status-pill pill-muted qa-mini-pill">公式</span>`
          }
        </label>
      </div>

      <div class="field-label-row" style="margin-block-start:0.2rem;align-items:center;gap:0.4rem">
        <span class="field-hint" style="flex:1;min-inline-size:0">${esc(aiStatusText)}</span>
        <button type="button" id="btn-qa-open-gemini" class="seg-option" style="white-space:nowrap;flex-shrink:0">${aiReady ? "切换模型/接口" : "配置 AI"}</button>
      </div>
    </section>
  `;

  if (isBatch) {
    const items = qa.batchItems;
    const pairedCount = items.filter((i) => i.originalUrl).length;
    container.innerHTML = `
      <aside class="setup-rail" aria-label="批量检查配置">
        <section class="rail-section">
          ${modeSwitcherHtml}
          <div class="field-label-row" style="margin-block-start:0.5rem">
            <h2 class="section-heading">放入断行后字幕稿（B列原底稿，C列断行稿）</h2>
          </div>

          <div class="rail-form-row rail-form-row-btn">
            <label class="rail-row-label" for="qa-master-url">总表链接</label>
            <input
              id="qa-master-url"
              type="url"
              class="text-input"
              placeholder="粘贴批量表格链接（B列原底稿，C列断行稿）"
              value="${esc(qa.masterSheetUrl)}"
              ${busy ? "disabled" : ""}
            />
            <button type="button" id="btn-qa-load-master" class="btn btn-compact" ${busy ? "disabled" : ""}>读取</button>
          </div>

          <div class="btn-row-equal">
            <button type="button" id="btn-qa-load-master-2" class="btn btn-compact" ${busy ? "disabled" : ""}>
              ${icons.cloudSync}
              <span>读取批量表</span>
            </button>
            <label class="btn btn-compact" style="cursor:${busy ? "not-allowed" : "pointer"}">
              ${icons.upload}
              <span>导入总表 .xlsx</span>
              <input id="qa-master-file-input" type="file" accept=".xlsx" hidden ${busy ? "disabled" : ""} />
            </label>
          </div>

          ${
            items.length > 0
              ? `<span class="field-hint">已解析 <strong>${items.length}</strong> 份待检查稿（<strong>${pairedCount}</strong> 份已配对原底稿）· 可先点右侧「预览」核对内容</span>`
              : `<span class="field-hint">B 列放原底稿（可选对比防删字），C 列放断行后字幕稿（也可只放断行稿）</span>`
          }
        </section>

        ${quickOptionsHtml}

        <div class="rail-cta-footer" style="margin-block-start:auto">
          ${
            busy
              ? qa.busyKind === "checking"
                ? `<button type="button" id="btn-qa-pause" class="btn btn-block">⏸ 停止批量检查</button>`
                : qa.busyKind === "writing"
                  ? `<button type="button" class="btn btn-block" disabled>⏳ 正在写回云端副本...</button>`
                  : `<button type="button" class="btn btn-block" disabled>⏳ 正在加载表格...</button>`
              : `<button type="button" id="btn-qa-batch-run" class="btn btn-primary btn-block" ${items.length === 0 ? "disabled" : ""}>
                  ${icons.play}
                  <span>开始批量检查（不改原表）</span>
                </button>
                <button type="button" id="btn-qa-batch-run-write" class="btn btn-block btn-connected" ${items.length === 0 ? "disabled" : ""}>
                  ${icons.cloudSync}
                  <span>检查并自动写回 _已检查 副本</span>
                </button>`
          }
        </div>
      </aside>
    `;
  } else {
    const mainHeader = activeSheet
      ? (activeSheet.headerRows[activeSheet.headerRows.length - 1] ?? [])
      : [];
    const colCount = activeSheet
      ? Math.max(mainHeader.length, activeSheet.rows[0]?.rawCells.length ?? 0)
      : 0;
    const renderColSelect = (id: string, selectedIdx: number, allowNone: boolean) => {
      const htmlOpts: string[] = [];
      if (allowNone) {
        htmlOpts.push(`<option value="-1" ${selectedIdx < 0 ? "selected" : ""}>（无 / 不指定）</option>`);
      }
      for (let c = 0; c < colCount; c += 1) {
        const letStr = colIndexToLetters(c);
        const h = (mainHeader[c] ?? "").trim();
        htmlOpts.push(
          `<option value="${c}" ${c === selectedIdx ? "selected" : ""}>${esc(h ? `${letStr} 列 · ${h.slice(0, 16)}` : `${letStr} 列`)}</option>`,
        );
      }
      return `<select id="${id}" class="select-input">${htmlOpts.join("")}</select>`;
    };

    const canWriteCloud = Boolean(activeSheet?.sourceSpreadsheetId || qa.outputSheetUrl.trim());

    container.innerHTML = `
      <aside class="setup-rail" aria-label="字幕检查任务配置">
        <section class="rail-section">
          ${modeSwitcherHtml}
          <div class="field-label-row" style="margin-block-start:0.5rem">
            <h2 class="section-heading">待检查字幕稿导入</h2>
            ${
              hasLbWorkbook
                ? `<button type="button" id="btn-qa-from-lb" class="seg-option" ${busy ? "disabled" : ""}>从断行区载入</button>`
                : ""
            }
          </div>

          <div class="rail-form-row rail-form-row-btn">
            <label class="rail-row-label" for="qa-source-url">待检表格</label>
            <input
              id="qa-source-url"
              type="url"
              class="text-input"
              placeholder="粘贴待检查 Google 表格链接"
              value="${esc(qa.sourceSheetUrl)}"
              ${busy ? "disabled" : ""}
            />
            <button type="button" id="btn-qa-load-google" class="btn btn-compact" ${busy ? "disabled" : ""}>读取</button>
          </div>

          <div class="btn-row-equal">
            <button type="button" id="btn-qa-load-google-2" class="btn btn-compact" ${busy ? "disabled" : ""}>
              ${icons.cloudSync}
              <span>读取 Google 表格</span>
            </button>
            <label class="btn btn-compact" style="cursor:${busy ? "not-allowed" : "pointer"}">
              ${icons.upload}
              <span>导入 .xlsx / .csv</span>
              <input id="qa-file-input" type="file" accept=".xlsx,.csv,.tsv" hidden ${busy ? "disabled" : ""} />
            </label>
          </div>

          ${
            wb
              ? `<span class="field-hint">当前已载入：<strong>${esc(wb.fileName)}</strong> · ${esc(wb.activeSheetName)}（${activeSheet?.rows.length ?? 0} 行）</span>`
              : ""
          }

          ${
            wb && wb.sheetNames.length > 1
              ? `<div class="field-group">
                  <label class="field-label" for="qa-sheet-select">切换工作表 (Sheet)</label>
                  <select id="qa-sheet-select" class="select-input" ${busy ? "disabled" : ""}>
                    ${wb.sheetNames
                      .map(
                        (sn) =>
                          `<option value="${esc(sn)}" ${sn === wb.activeSheetName ? "selected" : ""}>${esc(sn)}（${wb.sheets[sn]?.rows.length ?? 0} 行）</option>`,
                      )
                      .join("")}
                  </select>
                </div>`
              : ""
          }

          <details class="compact-details" ${qa.originalWorkbook ? "open" : ""}>
            <summary>绑定原底稿做防删字对比（可选）</summary>
            <div class="rail-form-row rail-form-row-btn" style="margin-block-start:0.4rem">
              <label class="rail-row-label" for="qa-orig-url">原底稿</label>
              <input
                id="qa-orig-url"
                type="url"
                class="text-input"
                placeholder="粘贴断行前原底稿 Google 链接"
                value="${esc(qa.originalSheetUrl)}"
                ${busy ? "disabled" : ""}
              />
              <button type="button" id="btn-qa-load-orig" class="btn btn-compact" ${busy ? "disabled" : ""}>绑定</button>
            </div>
            <div class="btn-row-equal" style="margin-block-start:0.35rem">
              <label class="btn btn-compact" style="cursor:${busy ? "not-allowed" : "pointer"}">
                ${icons.upload}
                <span>本地原底稿 .xlsx</span>
                <input id="qa-orig-file-input" type="file" accept=".xlsx,.csv,.tsv" hidden ${busy ? "disabled" : ""} />
              </label>
              ${
                qa.originalWorkbook
                  ? `<button type="button" id="btn-qa-clear-orig" class="btn btn-compact">解除绑定</button>`
                  : ""
              }
            </div>
            ${
              qa.originalWorkbook
                ? `<span class="field-hint">已绑定原稿：<strong>${esc(qa.originalWorkbook.fileName)}</strong> · ${esc(qa.originalWorkbook.activeSheetName)}</span>`
                : ""
            }
          </details>

          <details class="compact-details" ${qa.outputSheetUrl.trim() ? "open" : ""}>
            <summary>另存到其他表格（默认写回原表新建 _已检查）</summary>
            <div class="rail-form-row" style="margin-block-start:0.4rem">
              <label class="rail-row-label" for="qa-output-url">另存链接</label>
              <input
                id="qa-output-url"
                type="url"
                class="text-input"
                placeholder="留空则直接写回原表新建 _已检查"
                value="${esc(qa.outputSheetUrl)}"
                ${busy ? "disabled" : ""}
              />
            </div>
          </details>
        </section>

        ${quickOptionsHtml}

        ${
          activeSheet && colCount > 0
            ? `<section class="rail-section">
                <details class="compact-details">
                  <summary>显式确认列映射（目标列：${colIndexToLetters(activeSheet.columnMap.targetCol)} 列）</summary>
                  <div class="col-grid-2" style="margin-block-start:0.5rem">
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-target">目标字幕列</label>
                      ${renderColSelect("sel-qa-col-target", activeSheet.columnMap.targetCol, false)}
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-role">角色列</label>
                      ${renderColSelect("sel-qa-col-role", activeSheet.columnMap.characterCol, true)}
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-zh">中文列</label>
                      ${renderColSelect("sel-qa-col-zh", activeSheet.columnMap.chineseCol, true)}
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-en">英文列</label>
                      ${renderColSelect("sel-qa-col-en", activeSheet.columnMap.englishCol, true)}
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-filter">筛选列</label>
                      ${renderColSelect("sel-qa-col-filter", activeSheet.columnMap.filterCol ?? -1, true)}
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="sel-qa-col-note">备注列</label>
                      ${renderColSelect("sel-qa-col-note", activeSheet.columnMap.noteCol, true)}
                    </div>
                  </div>
                </details>
              </section>`
            : ""
        }

        <div class="rail-cta-footer" style="margin-block-start:auto">
          ${
            busy
              ? qa.busyKind === "checking"
                ? `<button type="button" id="btn-qa-pause" class="btn btn-block">⏸ 停止当前检查</button>`
                : qa.busyKind === "writing"
                  ? `<button type="button" class="btn btn-block" disabled>⏳ 正在写回云端副本...</button>`
                  : `<button type="button" class="btn btn-block" disabled>⏳ 正在加载表格...</button>`
              : `<button type="button" id="btn-qa-run" class="btn btn-primary btn-block" ${!activeSheet ? "disabled" : ""}>
                  ${icons.play}
                  <span>${qa.report ? "重新执行全面检查" : "开始全面检查"}</span>
                </button>`
          }
          <div class="btn-row-equal">
            <button type="button" id="btn-qa-sync-gs" class="btn btn-compact ${qa.report && canWriteCloud ? "btn-connected" : ""}" ${busy || !qa.report || !canWriteCloud ? "disabled" : ""} title="克隆原表新建「${esc(activeSheet?.sheetName ?? "Sheet")}_已检查」副本子表，不改原表">
              ${icons.cloudSync}
              <span>写回副本 (_已检查)</span>
            </button>
            <button type="button" id="btn-qa-export-xlsx" class="btn btn-compact" ${busy || !qa.report ? "disabled" : ""}>
              ${icons.download}
              <span>导出 .xlsx</span>
            </button>
          </div>
          ${
            (() => {
              const safeUrl = sanitizeHttpUrl(qa.lastWrittenUrl);
              return safeUrl
                ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" class="qa-written-link">打开已生成的 Google 副本子表 ↗</a>`
                : "";
            })()
          }
        </div>
      </aside>
    `;
  }

  // Bind mode switchers
  container.querySelectorAll<HTMLButtonElement>("[data-qa-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (store.busy) return;
      const next = btn.dataset.qaMode as QaWorkMode;
      if (store.qa.mode === next) return;
      store.qa.mode = next;
      store.qa.batchInspectingItemId = null;
      store.notice = null;
      notifyStateChanged();
    });
  });

  // Bind single-mode inputs
  container.querySelector<HTMLInputElement>("#qa-source-url")?.addEventListener("input", (e) => {
    store.qa.sourceSheetUrl = (e.target as HTMLInputElement).value;
  });
  container.querySelector<HTMLInputElement>("#qa-output-url")?.addEventListener("input", (e) => {
    store.qa.outputSheetUrl = (e.target as HTMLInputElement).value;
  });
  container.querySelector("#btn-qa-load-google")?.addEventListener("click", actions.onLoadGoogleSheet);
  container.querySelector("#btn-qa-load-google-2")?.addEventListener("click", actions.onLoadGoogleSheet);
  container.querySelector("#btn-qa-from-lb")?.addEventListener("click", actions.onSendFromLineBreak);
  container.querySelector<HTMLInputElement>("#qa-file-input")?.addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) actions.onImportFile(f);
  });
  container.querySelector<HTMLSelectElement>("#qa-sheet-select")?.addEventListener("change", (e) => {
    actions.onSwitchSheet((e.target as HTMLSelectElement).value);
  });

  container.querySelector<HTMLInputElement>("#qa-orig-url")?.addEventListener("input", (e) => {
    store.qa.originalSheetUrl = (e.target as HTMLInputElement).value;
  });
  container.querySelector("#btn-qa-load-orig")?.addEventListener("click", actions.onLoadOriginalGoogle);
  container.querySelector<HTMLInputElement>("#qa-orig-file-input")?.addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) actions.onImportOriginalFile(f);
  });
  container.querySelector("#btn-qa-clear-orig")?.addEventListener("click", actions.onClearOriginal);

  // Bind column-map overrides
  const bindColOverride = (id: string, key: "targetCol" | "characterCol" | "chineseCol" | "englishCol" | "filterCol" | "noteCol") => {
    container.querySelector<HTMLSelectElement>(`#${id}`)?.addEventListener("change", (e) => {
      if (!activeSheet) return;
      const val = parseInt((e.target as HTMLSelectElement).value, 10);
      activeSheet.columnMap[key] = val;
      store.qa.report = null;
      notifyStateChanged();
    });
  };
  bindColOverride("sel-qa-col-target", "targetCol");
  bindColOverride("sel-qa-col-role", "characterCol");
  bindColOverride("sel-qa-col-zh", "chineseCol");
  bindColOverride("sel-qa-col-en", "englishCol");
  bindColOverride("sel-qa-col-filter", "filterCol");
  bindColOverride("sel-qa-col-note", "noteCol");

  // Bind batch inputs
  container.querySelector<HTMLInputElement>("#qa-master-url")?.addEventListener("input", (e) => {
    store.qa.masterSheetUrl = (e.target as HTMLInputElement).value;
  });
  container.querySelector("#btn-qa-load-master")?.addEventListener("click", actions.onLoadBatchMaster);
  container.querySelector("#btn-qa-load-master-2")?.addEventListener("click", actions.onLoadBatchMaster);
  container.querySelector<HTMLInputElement>("#qa-master-file-input")?.addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) actions.onImportBatchMasterFile(f);
  });

  // Bind language & quick toggles
  container.querySelector<HTMLSelectElement>("#qa-lang-select")?.addEventListener("change", (e) => {
    store.qa.langCode = (e.target as HTMLSelectElement).value;
    notifyStateChanged();
  });
  container.querySelectorAll<HTMLInputElement>("[data-qa-opt]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const key = cb.dataset.qaOpt as keyof QaOptions;
      (store.qa.options as unknown as Record<string, unknown>)[key] = cb.checked;
      notifyStateChanged();
    });
  });
  container.querySelector<HTMLSelectElement>("#qa-bt-target")?.addEventListener("change", (e) => {
    store.qa.options.backTranslateTarget = (e.target as HTMLSelectElement).value === "EN" ? "EN" : "ZH";
    notifyStateChanged();
  });

  // Bind dialogs & actions
  container.querySelector("#btn-qa-open-rules")?.addEventListener("click", actions.onOpenQaRulesDialog);
  container.querySelector("#btn-qa-open-gemini")?.addEventListener("click", actions.onOpenGeminiDialog);
  container.querySelector("#btn-qa-run")?.addEventListener("click", actions.onRunQa);
  container.querySelector("#btn-qa-pause")?.addEventListener("click", actions.onPauseQa);
  container.querySelector("#btn-qa-sync-gs")?.addEventListener("click", actions.onSyncGoogleSheet);
  container.querySelector("#btn-qa-export-xlsx")?.addEventListener("click", actions.onExportXlsx);
  container.querySelector("#btn-qa-batch-run")?.addEventListener("click", () => actions.onRunBatchAll(false));
  container.querySelector("#btn-qa-batch-run-write")?.addEventListener("click", () => actions.onRunBatchAll(true));
}

function renderGroupedLangOptions(selectedCode: string): string {
  const allSpecs = getActiveLineBreakSpecs();
  const tier1 = allSpecs.filter((s) => s.tier === 1);
  const tier2 = allSpecs.filter((s) => s.tier === 2);
  const tier3 = allSpecs.filter((s) => s.tier === 3);
  const renderOpt = (s: (typeof allSpecs)[number]) => {
    const tag = s.mode === "char" ? `${s.singleMax}字` : "尺子";
    return `<option value="${esc(s.code)}" ${s.code === selectedCode ? "selected" : ""}>${esc(s.name)}（${esc(tag)}）</option>`;
  };
  return `
    <optgroup label="第一梯队 · 常用字符数语种">${tier1.map(renderOpt).join("")}</optgroup>
    <optgroup label="常规字符数语种">${tier2.map(renderOpt).join("")}</optgroup>
    <optgroup label="尺子型语种（正则暂跳过）">${tier3.map(renderOpt).join("")}</optgroup>
  `;
}
