import { resolveLineBreakSpec } from "../linebreak/presets";
import { resolveQaRegexProfile } from "../qa/regex-profiles";
import { DEFAULT_QA_OPTIONS, type QaOptions } from "../qa/types";
import { icons } from "./icons";
import { notifyStateChanged, store } from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface RuleToggleDef {
  key: keyof QaOptions;
  label: string;
  desc: string;
  tag?: string;
}

const BASELINE_GROUPS: Array<{ title: string; badge: string; items: RuleToggleDef[] }> = [
  {
    title: "断行与格式硬规则（默认全开 · 0 成本）",
    badge: "纯规则",
    items: [
      { key: "checkLengthAndAt", label: "字符上限与漏断 / 多断", desc: "按当前语种标尺校验 ≤上限多加 @、>上限漏加 @（47~49 无标点软放行）及单半行超长，自动跳过图解词与摘自" },
      { key: "checkAtSyntax", label: "@ 符号格式与个数", desc: "白色字幕行最多 1 个 @、禁止首尾 @、禁止 @ 前后空格（可一键修复）", tag: "可修" },
      { key: "checkAtBalance", label: "@ 前后长度均衡度", desc: "上下行长度比达到 ≥3 倍（较短侧 < 1/3）时提示调整" },
      { key: "checkPeriodBeforeAt", label: "句号处断行漏分屏 (.@)", desc: "自动识别 .@ / ။@ / ।@ / ។@，区分两句完整短句（提示）与半句拼新句（报错）" },
      { key: "checkManualNewline", label: "白色字幕行禁止手动换行符", desc: "拦截 Alt+Enter / \\n，确保仅用 @ 断行" },
      { key: "checkExtraSpaces", label: "多余空格排查与安全清理", desc: "仅限目标列；自动保护泰语句内双空格，图解词不默认误删", tag: "可修" },
      { key: "checkTargetFormula", label: "目标列残留公式排查转纯值", desc: "防止公式残留导致后期剪辑导出失败", tag: "可修" },
      { key: "checkEmptyRowsAndNoSub", label: "删除完全空白行 & 不出字幕备注", desc: "清理三语全空行且严格保留原 Line 序号不重排；提示备注「不出字幕」行", tag: "可修" },
    ],
  },
  {
    title: "底色与字体样式规范（默认全开 · 0 成本）",
    badge: "纯规则",
    items: [
      { key: "checkGreenHighlight", label: "高亮绿色底色 (#00FF00)", desc: "Title / Caption 必须绿底，Subtitle（摘自）及常规字幕禁止绿底，检测杂色底", tag: "可修" },
      { key: "checkFontColorBold", label: "深红1+加粗 vs 黑色细体", desc: "联动角色列/筛选列/中英文红粗，精准拦截神话漏红粗、教会诗歌误标红及拆屏续行漏继承", tag: "可修" },
      { key: "checkRichTextAndBibleNotice", label: "局部混色富文本 & 圣经版权提示", desc: "检测台词夹带神话书名局部混色；含圣经引用时全局提示核对圣经署名版权" },
    ],
  },
  {
    title: "数据完整性与原定稿核对（默认全开）",
    badge: "规则+可选AI",
    items: [
      { key: "checkNumbers", label: "归并拆行核对数字一致性", desc: "以外文列为锚点比对中/英/外数字（支持缅/阿/印地/泰等本地数字与罗马数字）" },
      { key: "checkDuplicates", label: "归并续行排重（防贴错内容）", desc: "自动合并续行并放行中英文一致的合法重复，精准揪出外文重复但源文不同的错贴" },
      { key: "checkOriginalDiff", label: "最终稿 vs 原底稿比对", desc: "绑定原底稿（断行前原稿 / 批量表 B 列）后，去 @ 归并逐字比对，揪出误删字母/漏标点与串位" },
      { key: "useAiForIntegrityDisambiguation", label: "AI 辅助复判可疑排重与拼写数字", desc: "可选开启：仅对模块 3 检出的可疑项用 Gemini 复判同义/拼写数字，降低误报", tag: "AI" },
    ],
  },
  {
    title: "字符型语种标点正则（尺子语系自动跳过）",
    badge: "纯规则",
    items: [
      { key: "checkLangPunctRegex", label: "全角/非法字符/标点空格/破折号正则", desc: "基于字符型语种规范检查全角标点、异常符号、标点连用与破折号" },
      { key: "checkScriptQuoteOverrides", label: "剧本专用引号覆盖规则", desc: "按《各语种情况》校验字幕稿竖形引号 / 法乌书名号规范" },
      { key: "checkLangSpecialRules", label: "字符型语种特例规则", desc: "菲语屏首省音撇号、荷兰语省略号、法语双标点空格、希腊语分号问号等" },
    ],
  },
];

export function countEnabledBaselineQaRules(opts: QaOptions): { enabled: number; total: number } {
  let total = 0;
  let enabled = 0;
  for (const g of BASELINE_GROUPS) {
    for (const item of g.items) {
      total += 1;
      if (opts[item.key]) enabled += 1;
    }
  }
  return { enabled, total };
}

export function mountQaRulesDialog(root: HTMLElement): {
  openQaRulesDialog: () => void;
} {
  const dlg = document.createElement("dialog");
  dlg.id = "dlg-qa-rules";
  dlg.className = "qa-rules-dialog";
  dlg.setAttribute("aria-labelledby", "dlg-qa-rules-title");
  dlg.setAttribute("closedby", "any");
  root.append(dlg);

  const renderContent = () => {
    const opts = store.qa.options;
    const spec = resolveLineBreakSpec(store.qa.langCode);
    const regexProf = resolveQaRegexProfile(spec);
    const counts = countEnabledBaselineQaRules(opts);

    dlg.innerHTML = `
      <div class="dialog-header">
        <div>
          <h2 id="dlg-qa-rules-title" class="dialog-title">字幕检查项设置（已启用 ${counts.enabled}/${counts.total} 项基础规则）</h2>
          <p class="field-hint" style="margin:0.2rem 0 0">基础规则默认全开且按目标语种自动适配（例如泰语自动保护双空格、尺子语系自动跳过正则），一般无需每次改动。</p>
        </div>
        <button type="button" class="seg-option" data-close-qa-rules aria-label="关闭">${icons.close}</button>
      </div>
      <div class="dialog-body qa-rules-dlg-body">
        ${
          regexProf.deferredRulerLang
            ? `<div class="qa-hint-banner qa-hint-warn">当前选定语种「${esc(spec.name)}」为尺子型语系（mode=ruler），标点正则组将自动跳过；其他检查照常生效。</div>`
            : `<div class="qa-hint-banner">当前语种「${esc(spec.name)}」自动适配规则：${esc(regexProf.notes || "标准字符型语种规范")}</div>`
        }

        <div class="qa-rules-grid">
          ${BASELINE_GROUPS.map(
            (g) => `
            <section class="qa-rules-card">
              <div class="qa-rules-card-head">
                <strong>${esc(g.title)}</strong>
                <span class="settings-status-pill pill-muted qa-mini-pill">${esc(g.badge)}</span>
              </div>
              <div class="qa-rules-card-list">
                ${g.items
                  .map(
                    (it) => `
                  <label class="qa-rule-item">
                    <input type="checkbox" data-qa-dlg-opt="${it.key}" ${opts[it.key] ? "checked" : ""} />
                    <div class="qa-rule-item-text">
                      <div class="qa-rule-item-title">
                        <span>${esc(it.label)}</span>
                        ${it.tag ? `<span class="settings-status-pill ${it.tag === "AI" ? "pill-info" : "pill-ok"} qa-mini-pill">${esc(it.tag)}</span>` : ""}
                      </div>
                      <div class="qa-rule-item-desc">${esc(it.desc)}</div>
                    </div>
                  </label>`,
                  )
                  .join("")}
              </div>
            </section>`,
          ).join("")}

          <section class="qa-rules-card">
            <div class="qa-rules-card-head">
              <strong>附加细节参数</strong>
              <span class="settings-status-pill pill-muted qa-mini-pill">微调</span>
            </div>
            <div class="qa-rules-card-list">
              <label class="qa-rule-item">
                <input type="checkbox" data-qa-dlg-opt="excludeSubtitleLengthCheck" ${opts.excludeSubtitleLengthCheck ? "checked" : ""} />
                <div class="qa-rule-item-text">
                  <div class="qa-rule-item-title"><span>长度检查自动排除「摘自 (Subtitle)」</span></div>
                  <div class="qa-rule-item-desc">摘自使用独立标尺与省略规则，建议保持排除避免误报</div>
                </div>
              </label>
              <label class="qa-rule-item">
                <input type="checkbox" data-qa-dlg-opt="generateAudioPinyin" ${opts.generateAudioPinyin ? "checked" : ""} />
                <div class="qa-rule-item-text">
                  <div class="qa-rule-item-title"><span>生成拼音时同步处理「诗歌/音频列」</span></div>
                  <div class="qa-rule-item-desc">当表格存在音频列且开启拼音生成时，同步在音频列左侧插入拼音</div>
                </div>
              </label>
              <div class="qa-ratio-row">
                <label for="inp-qa-max-ratio"><code>@</code> 前后最大允许长度倍数（默认 3.0 倍）：</label>
                <input id="inp-qa-max-ratio" type="number" min="1.5" max="6" step="0.1" class="text-input" style="max-inline-size:90px" value="${opts.maxAtRatio}" />
              </div>
            </div>
          </section>
        </div>
      </div>
      <div class="dialog-footer" style="display:flex;justify-content:space-between;align-items:center;padding:0.75rem 1.1rem;border-top:1px solid var(--border-subtle)">
        <button type="button" id="btn-qa-rules-reset" class="btn btn-compact">恢复默认全开</button>
        <button type="button" class="btn btn-primary btn-compact" data-close-qa-rules>完成</button>
      </div>
    `;

    dlg.querySelectorAll("[data-close-qa-rules]").forEach((el) => {
      el.addEventListener("click", () => dlg.close());
    });
    dlg.querySelectorAll<HTMLInputElement>("[data-qa-dlg-opt]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.dataset.qaDlgOpt as keyof QaOptions;
        (store.qa.options as unknown as Record<string, unknown>)[key] = cb.checked;
        notifyStateChanged();
        renderContent();
      });
    });
    dlg.querySelector<HTMLInputElement>("#inp-qa-max-ratio")?.addEventListener("change", (e) => {
      const v = parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(v) && v >= 1.5 && v <= 6) {
        store.qa.options.maxAtRatio = v;
        notifyStateChanged();
      }
    });
    dlg.querySelector("#btn-qa-rules-reset")?.addEventListener("click", () => {
      store.qa.options = {
        ...DEFAULT_QA_OPTIONS,
        // Keep the user's current top-level AI/assist toggles intact
        generatePinyinCol: store.qa.options.generatePinyinCol,
        insertBackTranslateCol: store.qa.options.insertBackTranslateCol,
        backTranslateTarget: store.qa.options.backTranslateTarget,
        runAiPart1LineBreak: store.qa.options.runAiPart1LineBreak,
        runAiPart2Translation: store.qa.options.runAiPart2Translation,
      };
      notifyStateChanged();
      renderContent();
    });
  };

  return {
    openQaRulesDialog: () => {
      renderContent();
      if (!dlg.open) dlg.showModal();
    },
  };
}
