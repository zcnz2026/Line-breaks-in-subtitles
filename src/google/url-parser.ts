export interface ParsedGoogleUrl {
  kind: "sheet" | "doc";
  id: string;
  gid: number | null;
}

const SHEET_PATH_RE = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{15,})/i;
const DOC_PATH_RE = /^\/document\/d\/([A-Za-z0-9_-]{15,})/i;
const DRIVE_FILE_PATH_RE = /^\/file\/d\/([A-Za-z0-9_-]{15,})/i;
const BARE_ID_RE = /^[A-Za-z0-9_-]{25,64}$/;
const GID_RE = /[?#&]gid=(\d+)/i;
const HTTP_URL_EXTRACT_RE = /https?:\/\/[^\s"'<>]+/gi;

/**
 * Validates that a URL uses strictly `http:` or `https:` and contains no control characters,
 * blocking `javascript:`, `data:`, `file:`, and `vbscript:` injection in `<a href>` / `window.open`.
 */
export function sanitizeHttpUrl(rawUrl: string | undefined | null): string {
  const s = String(rawUrl || "").trim();
  if (!s || /[\r\n\0]/.test(s) || !/^https?:\/\//i.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

export function buildCanonicalGoogleSheetUrl(id: string, gid?: number | null): string {
  const cleanId = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{15,120}$/.test(cleanId)) return "";
  const gidSuffix = typeof gid === "number" && Number.isInteger(gid) && gid >= 0 ? `#gid=${gid}` : "";
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(cleanId)}/edit${gidSuffix}`;
}

function tryParseGoogleHttpUrl(candidate: string): ParsedGoogleUrl | null {
  const safe = sanitizeHttpUrl(candidate);
  if (!safe) return null;
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "docs.google.com") {
    const sheetMatch = SHEET_PATH_RE.exec(parsed.pathname);
    if (sheetMatch) {
      const gidMatch = GID_RE.exec(`${parsed.search}${parsed.hash}`);
      return {
        kind: "sheet",
        id: sheetMatch[1],
        gid: gidMatch ? Number.parseInt(gidMatch[1], 10) : null,
      };
    }
    const docMatch = DOC_PATH_RE.exec(parsed.pathname);
    if (docMatch) {
      return { kind: "doc", id: docMatch[1], gid: null };
    }
    return null;
  }
  if (host === "drive.google.com") {
    const fileMatch = DRIVE_FILE_PATH_RE.exec(parsed.pathname);
    if (fileMatch) {
      return { kind: "doc", id: fileMatch[1], gid: null };
    }
    if (parsed.pathname === "/open" || parsed.pathname === "/uc") {
      const idParam = parsed.searchParams.get("id") ?? "";
      if (/^[A-Za-z0-9_-]{15,}$/.test(idParam)) {
        return { kind: "doc", id: idParam, gid: null };
      }
    }
    return null;
  }
  return null;
}

export function parseGoogleResourceUrl(
  rawInput: string,
  defaultKind: "sheet" | "doc" = "sheet",
): ParsedGoogleUrl | null {
  const input = (rawInput || "").trim();
  if (!input) return null;

  // Reject explicit dangerous URI schemes (e.g. javascript:, data:, file:, vbscript:)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) && !/^https?:\/\//i.test(input)) {
    return null;
  }

  // Direct URL parse (supports full https://docs.google.com/... or scheme-less docs.google.com/...)
  const directCandidate = /^(?:docs|drive)\.google\.com\//i.test(input)
    ? `https://${input}`
    : input;
  const directParsed = tryParseGoogleHttpUrl(directCandidate);
  if (directParsed) return directParsed;

  // Extract embedded https:// Google URLs from mixed cell text safely
  for (const m of input.matchAll(HTTP_URL_EXTRACT_RE)) {
    const found = tryParseGoogleHttpUrl(m[0]);
    if (found) return found;
  }

  if (BARE_ID_RE.test(input)) {
    return { kind: defaultKind, id: input, gid: null };
  }

  return null;
}
