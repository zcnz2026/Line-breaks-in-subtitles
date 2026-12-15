export interface DiagLogEntry {
  time: string;
  level: "INFO" | "WARN" | "ERROR";
  module: string;
  message: string;
  detail?: string;
}

const MAX_LOG_ENTRIES = 400;
const entries: DiagLogEntry[] = [];
const listeners = new Set<() => void>();

function formatDetail(detail: unknown): string | undefined {
  if (detail === undefined || detail === null || detail === "") return undefined;
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

let notifyFrameId: number | null = null;
const pendingDiskLines: string[] = [];
let diskFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushNotifyNow(): void {
  notifyFrameId = null;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

function scheduleNotify(immediate = false): void {
  if (immediate || typeof window === "undefined" || typeof requestAnimationFrame !== "function") {
    if (notifyFrameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(notifyFrameId);
      notifyFrameId = null;
    }
    flushNotifyNow();
    return;
  }
  if (notifyFrameId === null) {
    notifyFrameId = requestAnimationFrame(flushNotifyNow);
  }
}

function flushPendingDiskLogs(): void {
  if (diskFlushTimer !== null) {
    clearTimeout(diskFlushTimer);
    diskFlushTimer = null;
  }
  if (pendingDiskLines.length === 0) return;
  const batchLines = pendingDiskLines.splice(0, pendingDiskLines.length);
  try {
    if (typeof window === "undefined" || typeof fetch === "undefined") return;
    const token = sessionStorage.getItem("wb_session_token") ?? "";
    void fetch("/api/append_diag_log", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": token,
      },
      body: JSON.stringify({ lines: batchLines }),
    }).catch(() => {});
  } catch {
    // ignore disk log bridge errors
  }
}

function persistToHostDiskLog(entry: DiagLogEntry): void {
  if (typeof window === "undefined" || typeof fetch === "undefined") return;
  const line = `[${entry.time}][${entry.level}][${entry.module}] ${entry.message}${entry.detail ? ` | ${entry.detail.replace(/\s+/g, " ")}` : ""}`;
  pendingDiskLines.push(line);
  if (pendingDiskLines.length >= 40) {
    flushPendingDiskLogs();
    return;
  }
  if (diskFlushTimer === null) {
    diskFlushTimer = setTimeout(flushPendingDiskLogs, 400);
  }
}

function pushEntry(level: DiagLogEntry["level"], module: string, message: string, detail?: unknown): void {
  const entry: DiagLogEntry = {
    time: new Date().toISOString(),
    level,
    module,
    message,
    detail: formatDetail(detail),
  };
  entries.push(entry);
  if (entries.length > MAX_LOG_ENTRIES) {
    entries.splice(0, entries.length - MAX_LOG_ENTRIES);
  }
  persistToHostDiskLog(entry);
  scheduleNotify();
}

export const diagLog = {
  info(tag: string, msg: string, detail?: unknown): void {
    pushEntry("INFO", tag, msg, detail);
    if (typeof process !== "undefined" && process.env?.DEBUG_LINEBREAK) {
      console.log(`[INFO][${tag}] ${msg}`, detail ?? "");
    }
  },
  warn(tag: string, msg: string, detail?: unknown): void {
    pushEntry("WARN", tag, msg, detail);
    console.warn(`[WARN][${tag}] ${msg}`, detail ?? "");
  },
  error(tag: string, msg: string, detail?: unknown): void {
    pushEntry("ERROR", tag, msg, detail);
    console.error(`[ERROR][${tag}] ${msg}`, detail ?? "");
  },
  getEntries(): readonly DiagLogEntry[] {
    return entries;
  },
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  clear(): void {
    entries.length = 0;
    scheduleNotify(true);
  },
  exportText(): string {
    return entries
      .map((e) => `[${e.time}][${e.level}][${e.module}] ${e.message}${e.detail ? `\n${e.detail}` : ""}`)
      .join("\n");
  },
  downloadLogFile(): void {
    if (typeof document === "undefined") return;
    const blob = new Blob([this.exportText()], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subtitle-linebreak-log-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};
