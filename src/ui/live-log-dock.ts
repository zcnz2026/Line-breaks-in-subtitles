import { type DiagLogEntry, diagLog } from "../platform/diag-log";
import { notifyStateChanged, store } from "./state";

function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatLocalLogTime(iso: string): string {
  try {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return iso.slice(11, 19);
  }
}

function renderSingleLogItemHtml(e: DiagLogEntry): string {
  const lvlCls =
    e.level === "ERROR"
      ? "live-log-lvl-error"
      : e.level === "WARN"
        ? "live-log-lvl-warn"
        : "live-log-lvl-info";
  const detailHtml = e.detail
    ? `<details class="live-log-detail"><summary>查看详情</summary><pre>${esc(e.detail)}</pre></details>`
    : "";
  return `
    <div class="live-log-item">
      <div class="live-log-line">
        <span class="live-log-time">${esc(formatLocalLogTime(e.time))}</span>
        <span class="live-log-lvl ${lvlCls}">${esc(e.level)}</span>
        <span class="live-log-msg"><span class="live-log-mod">[${esc(e.module)}]</span>${esc(e.message)}</span>
      </div>
      ${detailHtml}
    </div>`;
}

function renderLogEntriesInnerHtml(entries: readonly DiagLogEntry[]): string {
  if (entries.length === 0) {
    return `<div class="live-log-empty">暂无运行日志。点击上方「开始断行」或「开始检查」后，此处将实时滚动显示导入解析、规则命中统计、AI 每一批次请求进度、耗时与密钥轮换状态。</div>`;
  }
  const recent = entries.slice(-120);
  return recent.map(renderSingleLogItemHtml).join("");
}

export interface LiveProgressBannerOptions {
  labelId: string;
  text: string;
  percent: number | null;
  subHint?: string;
  pauseButtonId?: string;
  pauseLabel?: string;
}

/**
 * Semantic native `<progress>` bar with separate `role="status"` polite live region.
 * Omit `value` attribute when `percent === null` for smooth indeterminate animation.
 */
export function renderLiveProgressBannerHtml(opts: LiveProgressBannerOptions): string {
  const clamped =
    opts.percent !== null && Number.isFinite(opts.percent)
      ? Math.max(0, Math.min(100, Math.round(opts.percent)))
      : null;
  const valueAttr = clamped !== null ? ` value="${clamped}"` : "";
  return `
    <div class="stage-progress-banner">
      <div class="stage-progress-top">
        <div class="stage-progress-status" role="status" aria-live="polite">
          <span id="${esc(opts.labelId)}" class="stage-progress-title">${esc(opts.text)}</span>
          ${opts.subHint ? `<span class="stage-progress-sub">${esc(opts.subHint)}</span>` : ""}
        </div>
        <div class="stage-progress-right">
          ${clamped !== null ? `<span class="stage-progress-pct">${clamped}%</span>` : ""}
          ${
            opts.pauseButtonId
              ? `<button type="button" id="${esc(opts.pauseButtonId)}" class="btn btn-compact">⏸ ${esc(opts.pauseLabel || "暂停并存断点")}</button>`
              : ""
          }
        </div>
      </div>
      <progress class="wb-progress" max="100"${valueAttr} aria-labelledby="${esc(opts.labelId)}"></progress>
    </div>
  `;
}

export function renderLiveLogDockHtml(): string {
  const entries = diagLog.getEntries();
  const isOpen = store.lineBreak.showLiveLogs;
  const latest = entries.length > 0 ? entries[entries.length - 1] : null;
  const collapsedPreview =
    !isOpen && latest
      ? `<span class="stage-log-latest-preview">${esc(formatLocalLogTime(latest.time))} [${esc(latest.module)}] ${esc(latest.message)}</span>`
      : "";

  return `
    <section class="stage-log-dock ${isOpen ? "is-open" : "is-collapsed"}" aria-label="实时运行日志">
      <div class="live-log-header stage-log-bar">
        <div class="live-log-title-wrap" style="min-inline-size:0;flex:1">
          <button type="button" id="btn-toggle-live-logs" class="seg-option stage-log-toggle" aria-expanded="${isOpen}">
            <span>${isOpen ? "▾ 实时运行日志" : "▸ 实时运行日志"}</span>
            <span id="wb-live-log-count" class="col-chip" style="margin-inline-start:0.25rem">${entries.length}</span>
          </button>
          ${collapsedPreview}
        </div>
        <div class="live-log-actions">
          <button type="button" id="btn-copy-live-logs" class="seg-option" ${entries.length === 0 ? "disabled" : ""}>复制</button>
          <button type="button" id="btn-export-live-logs" class="seg-option" ${entries.length === 0 ? "disabled" : ""}>导出 .txt</button>
          <button type="button" id="btn-clear-live-logs" class="seg-option" ${entries.length === 0 ? "disabled" : ""}>清空</button>
        </div>
      </div>
      ${
        isOpen
          ? `<div id="wb-live-log-stream" class="live-log-stream stage-log-stream" role="log" aria-live="polite">${renderLogEntriesInnerHtml(entries)}</div>`
          : ""
      }
    </section>
  `;
}

let installedGlobalLogSubscriber = false;
const lastRenderedEntryByStream = new WeakMap<HTMLElement, DiagLogEntry>();

/**
 * Installs a single lightweight incremental DOM updater on `diagLog` so incoming batch logs
 * append only newly added `.live-log-item` nodes without re-parsing 120 items on every tick.
 */
export function ensureGlobalLiveLogDomSync(): void {
  if (installedGlobalLogSubscriber) return;
  installedGlobalLogSubscriber = true;

  diagLog.subscribe(() => {
    if (typeof document === "undefined") return;
    const entries = diagLog.getEntries();
    const countEl = document.querySelector<HTMLElement>("#wb-live-log-count");
    if (countEl) countEl.textContent = String(entries.length);

    const copyBtn = document.querySelector<HTMLButtonElement>("#btn-copy-live-logs");
    const clearBtn = document.querySelector<HTMLButtonElement>("#btn-clear-live-logs");
    const exportBtn = document.querySelector<HTMLButtonElement>("#btn-export-live-logs");
    if (copyBtn) copyBtn.disabled = entries.length === 0;
    if (clearBtn) clearBtn.disabled = entries.length === 0;
    if (exportBtn) exportBtn.disabled = entries.length === 0;

    const streamEl = document.querySelector<HTMLElement>("#wb-live-log-stream");
    if (streamEl) {
      if (entries.length === 0) {
        streamEl.innerHTML = renderLogEntriesInnerHtml(entries);
        lastRenderedEntryByStream.delete(streamEl);
        return;
      }
      const prevTail = lastRenderedEntryByStream.get(streamEl);
      const recent = entries.slice(-120);
      const prevIdx = prevTail ? recent.lastIndexOf(prevTail) : -1;
      if (prevIdx >= 0 && !streamEl.querySelector(".live-log-empty")) {
        const delta = recent.slice(prevIdx + 1);
        if (delta.length > 0) {
          streamEl.insertAdjacentHTML("beforeend", delta.map(renderSingleLogItemHtml).join(""));
          while (streamEl.childElementCount > 120) {
            streamEl.firstElementChild?.remove();
          }
          streamEl.scrollTop = streamEl.scrollHeight;
        }
      } else {
        streamEl.innerHTML = renderLogEntriesInnerHtml(entries);
        streamEl.scrollTop = streamEl.scrollHeight;
      }
      lastRenderedEntryByStream.set(streamEl, recent[recent.length - 1]);
    } else {
      const previewEl = document.querySelector<HTMLElement>(".stage-log-latest-preview");
      const latest = entries[entries.length - 1];
      if (previewEl && latest) {
        previewEl.textContent = `${formatLocalLogTime(latest.time)} [${latest.module}] ${latest.message}`;
      }
    }
  });
}

export function bindLiveLogDockEvents(container: HTMLElement): void {
  ensureGlobalLiveLogDomSync();

  const streamEl = container.querySelector<HTMLElement>("#wb-live-log-stream");
  if (streamEl) {
    const entries = diagLog.getEntries();
    if (entries.length > 0) {
      lastRenderedEntryByStream.set(streamEl, entries[entries.length - 1]);
    }
    streamEl.scrollTop = streamEl.scrollHeight;
  }

  container.querySelector("#btn-toggle-live-logs")?.addEventListener("click", () => {
    store.lineBreak.showLiveLogs = !store.lineBreak.showLiveLogs;
    notifyStateChanged();
  });

  container.querySelector("#btn-copy-live-logs")?.addEventListener("click", async () => {
    const txt = diagLog.exportText();
    if (!txt) return;
    try {
      await navigator.clipboard.writeText(txt);
      const btn = container.querySelector<HTMLButtonElement>("#btn-copy-live-logs");
      if (btn) {
        btn.textContent = "已复制";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1200);
      }
    } catch {
      // ignore clipboard errors
    }
  });

  container.querySelector("#btn-clear-live-logs")?.addEventListener("click", () => {
    diagLog.clear();
    notifyStateChanged();
  });

  container.querySelector("#btn-export-live-logs")?.addEventListener("click", () => {
    diagLog.downloadLogFile();
  });
}
