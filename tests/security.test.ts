import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildTokenUsageCsv,
  recordTokenUsageEvent,
  resetInMemoryTokenUsageLedgerForTests,
} from "../src/ai/token-usage-ledger";
import {
  buildCanonicalGoogleSheetUrl,
  parseGoogleResourceUrl,
  sanitizeHttpUrl,
} from "../src/google/url-parser";
import {
  getCustomLineBreakSpecsMap,
  importLineBreakCustomizationsJson,
  resetAllLineBreakCustomizations,
} from "../src/linebreak/rule-registry";
import { unzipXlsxXmlEntries } from "../src/linebreak/xlsx-reader";
import { redactSensitiveLogText } from "../src/platform/diag-log";
import { extractQaBatchItemsFromRichGrid } from "../src/qa/qa-batch-master";
import {
  configureNativeSafeStorage,
  isNativeSafeStorageActive,
  readVault,
  writeVault,
} from "../server/secret-store.mjs";

describe("Application Security Hardening Regression Suite", () => {
  it("blocks javascript:/data:/spoofed-host URLs in url-parser, sanitizeHttpUrl, and QA batch extractor", () => {
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe("");
    expect(sanitizeHttpUrl("http:alert(1)")).toBe("");
    expect(sanitizeHttpUrl("file:///etc/passwd")).toBe("");
    expect(sanitizeHttpUrl("https://docs.google.com/spreadsheets/d/abc123456789012345/edit")).toBe(
      "https://docs.google.com/spreadsheets/d/abc123456789012345/edit",
    );

    // Malicious spreadsheet hyperlink embedding docs.google.com inside javascript: or attacker domain
    expect(
      parseGoogleResourceUrl("javascript:alert(1)//docs.google.com/spreadsheets/d/12345678901234567890"),
    ).toBeNull();
    expect(
      parseGoogleResourceUrl("https://evil.example/?next=docs.google.com/spreadsheets/d/12345678901234567890"),
    ).toBeNull();

    const valid = parseGoogleResourceUrl(
      "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=42",
    );
    expect(valid).toEqual({
      kind: "sheet",
      id: "1AbCdEfGhIjKlMnOpQrStUvWxYz",
      gid: 42,
    });
    expect(buildCanonicalGoogleSheetUrl(valid!.id, valid!.gid)).toBe(
      "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=42",
    );

    // Ensure QA batch master rejects javascript: links and canonicalizes valid ones
    const items = extractQaBatchItemsFromRichGrid([
      [{ text: "名称" }, { text: "剪辑推字幕用的稿子" }],
      [
        { text: "恶意测试" },
        {
          text: "点我",
          url: "javascript:alert(1)//docs.google.com/spreadsheets/d/12345678901234567890",
        },
      ],
      [
        { text: "正常意语稿" },
        {
          text: "意语第1期",
          url: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?usp=sharing#gid=7",
        },
      ],
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].subtitleUrl).toBe(
      "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=7",
    );
  });

  it("redacts API keys, OAuth tokens, client secrets, and query credentials in browser diagLog", () => {
    const raw = [
      "GET https://aiplatform.googleapis.com/v1/models?key=AIzaSySecretKey1234567890abcdef&x=1",
      "Authorization: Bearer ya29.a0AfH6SMFakeToken1234567890",
      "vertex=AQ.Ab8RN6FakeVertexKey1234567890123456",
      "custom=sk-proj-fake1234567890abcdef1234",
      '{"client_secret":"GOCSPX-fakeClientSecret123456","refresh_token":"1//0gFakeRefreshToken1234567890abcdef"}',
      "http://127.0.0.1:12345/?wb_token=deadbeef0123456789abcdef",
    ].join("\n");

    const redacted = redactSensitiveLogText(raw);
    expect(redacted).not.toContain("AIzaSySecretKey");
    expect(redacted).not.toContain("ya29.a0AfH6");
    expect(redacted).not.toContain("AQ.Ab8RN6");
    expect(redacted).not.toContain("sk-proj-fake");
    expect(redacted).not.toContain("GOCSPX-fake");
    expect(redacted).not.toContain("1//0gFake");
    expect(redacted).not.toContain("deadbeef0123456789abcdef");
    expect(redacted).toContain("[REDACTED]");
  });

  it("neutralizes CSV formula injection in buildTokenUsageCsv while preserving numeric fields", () => {
    resetInMemoryTokenUsageLedgerForTests();
    recordTokenUsageEvent({
      date: "2026-12-16",
      providerMode: "openai_compatible",
      model: '=CMD|" /C calc"!A0',
      calls: 2,
      inputTokens: 1000,
      outputTokens: 500,
    });
    const csv = buildTokenUsageCsv();
    expect(csv).toContain(`"'=CMD|"" /C calc""!A0"`);
    expect(csv).toContain(",2,1000,500,");
    resetInMemoryTokenUsageLedgerForTests();
  });

  it("blocks prototype pollution and HTML attribute breakout via imported rule JSON", () => {
    resetAllLineBreakCustomizations();
    const maliciousJson = JSON.stringify({
      customSpecsByCode: {
        __proto__: { polluted: true },
        constructor: { polluted: true },
        "xss-lang": {
          code: "xss-lang",
          name: "Test",
          fontFamily: `Arial'" onmouseover="alert(1)<script>`,
          singleMax: 46,
          doubleMax: 84,
        },
      },
      globalConfig: { minLineRatio: 0.33, maxLineRatio: 2.7, minShortScreenWarn: 15 },
    });
    const res = importLineBreakCustomizationsJson(maliciousJson);
    expect(res.specCount).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const spec = getCustomLineBreakSpecsMap()["xss-lang"];
    expect(spec.fontFamily).not.toContain('"');
    expect(spec.fontFamily).not.toContain("'");
    expect(spec.fontFamily).not.toContain("<");
    expect(spec.fontFamily).not.toContain("=");
    resetAllLineBreakCustomizations();
  });

  it("rejects out-of-bounds ZIP headers safely without crashing in xlsx-reader", async () => {
    // Minimal synthetic ZIP with a central directory pointing to an out-of-bounds localHeaderOffset
    const fileName = new TextEncoder().encode("xl/workbook.xml");
    const cd = new Uint8Array(46 + fileName.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint32(20, 100, true);
    cdv.setUint16(28, fileName.length, true);
    cdv.setUint32(42, 0x00ffffff, true); // out-of-bounds local header offset
    cd.set(fileName, 46);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.length, true);
    ev.setUint32(16, 0, true);

    const malformed = new Uint8Array(cd.length + eocd.length);
    malformed.set(cd, 0);
    malformed.set(eocd, cd.length);

    await expect(unzipXlsxXmlEntries(malformed)).rejects.toThrow(/损坏或越界/);
  });

  it("uses Electron safeStorage adapter (ES1:) cleanly and migrates legacy vaults losslessly", () => {
    const prevDir = process.env.WORKBENCH_USER_DATA_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-safestorage-test-"));
    process.env.WORKBENCH_USER_DATA_DIR = tmpDir;

    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`MOCK_ENC::${plain}`, "utf8"),
      decryptString: (buf: Buffer) => {
        const s = buf.toString("utf8");
        if (!s.startsWith("MOCK_ENC::")) throw new Error("bad cipher");
        return s.slice("MOCK_ENC::".length);
      },
    };

    try {
      // 1. Write a legacy vault first (using current platform legacy backend without safeStorage)
      configureNativeSafeStorage(null);
      expect(isNativeSafeStorageActive()).toBe(false);
      writeVault({ geminiKeys: ["AIzaSyLegacyMigrationKey12345678"] });
      const vaultFile = path.join(tmpDir, ".local-secrets", "vault.dat");
      if (process.platform !== "darwin") {
        expect(fs.readFileSync(vaultFile, "utf8").startsWith("ES1:")).toBe(false);
      }

      // 2. Enable native safeStorage adapter -> reading migrates legacy vault transparently to ES1:
      configureNativeSafeStorage(mockSafeStorage);
      expect(isNativeSafeStorageActive()).toBe(true);
      const migrated = readVault();
      expect(migrated.geminiKeys).toEqual(["AIzaSyLegacyMigrationKey12345678"]);
      expect(fs.readFileSync(vaultFile, "utf8").startsWith("ES1:")).toBe(true);

      // 3. Subsequent writes & reads use ES1: directly without legacy subprocesses
      writeVault({
        geminiKeys: ["AIzaSySafeStorageNativeKey987654"],
        customApiKeys: ["sk-native-safestorage-test"],
      });
      // Reset cache via re-configuring adapter so read hits disk decryption
      configureNativeSafeStorage(mockSafeStorage);
      const loaded = readVault();
      expect(loaded.geminiKeys).toEqual(["AIzaSySafeStorageNativeKey987654"]);
      expect(loaded.customApiKeys).toEqual(["sk-native-safestorage-test"]);
    } finally {
      configureNativeSafeStorage(null);
      if (prevDir === undefined) delete process.env.WORKBENCH_USER_DATA_DIR;
      else process.env.WORKBENCH_USER_DATA_DIR = prevDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe("Local Workbench Server Security Controls", () => {
    let server: http.Server;
    let port = 0;
    let token = "";
    let tmpDir = "";
    let prevUserDataDir: string | undefined;

    beforeAll(async () => {
      prevUserDataDir = process.env.WORKBENCH_USER_DATA_DIR;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-sec-test-"));
      process.env.WORKBENCH_USER_DATA_DIR = tmpDir;
      const mod = await import("../server/main.mjs");
      const started = await mod.startWorkbenchServer({ openBrowser: false, isDev: false });
      server = started.server;
      port = started.port;
      token = new URL(started.url).searchParams.get("wb_token") ?? "";
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      if (prevUserDataDir === undefined) delete process.env.WORKBENCH_USER_DATA_DIR;
      else process.env.WORKBENCH_USER_DATA_DIR = prevUserDataDir;
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("enforces X-Workbench-Token, exact-port Origin, Host DNS-rebinding guard, and security headers", async () => {
      // 1. Missing token -> 403
      const noTok = await fetch(`http://127.0.0.1:${port}/api/get_auth_status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(noTok.status).toBe(403);
      expect(noTok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(noTok.headers.get("x-frame-options")).toBe("DENY");
      expect(noTok.headers.get("referrer-policy")).toBe("no-referrer");

      // 2. Wrong-port localhost Origin -> 403
      const wrongOrigin = await fetch(`http://127.0.0.1:${port}/api/get_auth_status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Workbench-Token": token,
          Origin: "http://127.0.0.1:9999",
        },
        body: "{}",
      });
      expect(wrongOrigin.status).toBe(403);

      // 3. DNS rebinding spoofed Host header -> 403
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/api/get_auth_status",
            method: "POST",
            headers: {
              Host: "evil.rebind.example:1234",
              "Content-Type": "application/json",
              "X-Workbench-Token": token,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      expect(rebindStatus).toBe(403);

      // 4. Legitimate request with exact port & token -> 200
      const okResp = await fetch(`http://127.0.0.1:${port}/api/get_auth_status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Workbench-Token": token,
          Origin: `http://127.0.0.1:${port}`,
        },
        body: "{}",
      });
      expect(okResp.status).toBe(200);
    });

    it("blocks SSRF to cloud metadata, workbench self-loopback, and disallowed methods in proxy_custom_http", async () => {
      const callProxy = (payload: Record<string, unknown>) =>
        fetch(`http://127.0.0.1:${port}/api/proxy_custom_http`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Workbench-Token": token,
          },
          body: JSON.stringify(payload),
        });

      const metaAws = await callProxy({ url: "http://169.254.169.254/latest/meta-data/", method: "GET" });
      expect(metaAws.status).toBe(400);

      const metaGcp = await callProxy({ url: "http://metadata.google.internal/computeMetadata/v1/", method: "GET" });
      expect(metaGcp.status).toBe(400);

      const selfLoop = await callProxy({
        url: `http://127.0.0.1:${port}/api/get_plain_gemini_keys`,
        method: "POST",
      });
      expect(selfLoop.status).toBe(400);

      const badMethod = await callProxy({
        url: "http://127.0.0.1:11434/v1/models",
        method: "DELETE",
      });
      expect(badMethod.status).toBe(400);
    });

    it("rejects prototype pollution keys in save_token_usage_pricing", async () => {
      const resp = await fetch(`http://127.0.0.1:${port}/api/save_token_usage_pricing`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Workbench-Token": token,
        },
        body: '{"currency":"$","pricingByModel":{"__proto__":{"inputPerMillion":1,"outputPerMillion":2},"gemini-4-hydrogen":{"inputPerMillion":0.5,"outputPerMillion":1.5}}}',
      });
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as {
        ok: boolean;
        result: { pricingByModel: Record<string, unknown> };
      };
      expect(data.ok).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(data.result.pricingByModel, "__proto__")).toBe(false);
      expect(data.result.pricingByModel["gemini-4-hydrogen"]).toEqual({
        inputPerMillion: 0.5,
        outputPerMillion: 1.5,
      });
    });
  });
});
