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

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

function persistToHostDiskLog(entry: DiagLogEntry): void {
  try {
    if (typeof window === "undefined" || typeof fetch === "undefined") return;
    const token = sessionStorage.getItem("wb_session_token") ?? "";
    const line = `[${entry.time}][${entry.level}][${entry.module}] ${entry.message}${entry.detail ? ` | ${entry.detail.replace(/\s+/g, " ")}` : ""}`;
    void fetch("/api/append_diag_log", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": token,
      },
      body: JSON.stringify({ line }),
    }).catch(() => {});
  } catch {
    // ignore disk log bridge errors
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
  notify();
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
    notify();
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
