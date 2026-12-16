import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function getSecretDir() {
  const baseDir = path.resolve(process.env.WORKBENCH_USER_DATA_DIR || process.cwd());
  return path.join(baseDir, ".local-secrets");
}

function getVaultFile() {
  return path.join(getSecretDir(), "vault.dat");
}

const KEYCHAIN_SERVICE = "com.zcnz2026.subtitle-linebreak";
const KEYCHAIN_ACCOUNT = "vault";
const SAFE_STORAGE_PREFIX = "ES1:";

let nativeSafeStorage = null;

function ensureDir() {
  const dir = getSecretDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function resolveWindowsPowerShellBin() {
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const fullPath = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(fullPath) ? fullPath : "powershell";
}

function dpapiProtect(plainText) {
  const b64In = Buffer.from(plainText, "utf8").toString("base64");
  const ps =
    "Add-Type -AssemblyName System.Security; " +
    "$b64 = [Console]::In.ReadToEnd().Trim(); " +
    "$bytes = [Convert]::FromBase64String($b64); " +
    "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Convert]::ToBase64String($enc)";
  return execFileSync(resolveWindowsPowerShellBin(), ["-NoProfile", "-NonInteractive", "-Command", ps], {
    input: b64In,
    encoding: "utf8",
  }).trim();
}

function dpapiUnprotect(b64Cipher) {
  const clean = b64Cipher.replace(/[^A-Za-z0-9+/=]/g, "");
  const ps =
    "Add-Type -AssemblyName System.Security; " +
    "$b64 = [Console]::In.ReadToEnd().Trim(); " +
    "$enc = [Convert]::FromBase64String($b64); " +
    "$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Text.Encoding]::UTF8.GetString($dec)";
  return execFileSync(resolveWindowsPowerShellBin(), ["-NoProfile", "-NonInteractive", "-Command", ps], {
    input: clean,
    encoding: "utf8",
  });
}

let cachedVaultKey = "";
let cachedVaultMtimeMs = -1;
let cachedVaultObj = null;

function resetVaultCache() {
  cachedVaultKey = "";
  cachedVaultMtimeMs = -1;
  cachedVaultObj = null;
}

export function configureNativeSafeStorage(adapter) {
  nativeSafeStorage =
    adapter &&
    typeof adapter.isEncryptionAvailable === "function" &&
    typeof adapter.encryptString === "function" &&
    typeof adapter.decryptString === "function"
      ? adapter
      : null;
  resetVaultCache();
}

export function isNativeSafeStorageActive() {
  try {
    return Boolean(nativeSafeStorage && nativeSafeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function cloneVaultObj(obj) {
  return obj && typeof obj === "object" ? JSON.parse(JSON.stringify(obj)) : {};
}

function writeFileAtomicSecure(targetPath, content) {
  ensureDir();
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
}

function readLegacyDarwinKeychain() {
  try {
    const hex = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", KEYCHAIN_SERVICE, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!hex) return null;
    const parsed = JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readLegacyLinuxAesVault(raw) {
  const keyFile = path.join(getSecretDir(), "master.key");
  if (!fs.existsSync(keyFile)) return {};
  const key = fs.readFileSync(keyFile);
  const [ivHex, tagHex, dataHex] = raw.split(":");
  if (!ivHex || !tagHex || !dataHex) return {};
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
  return JSON.parse(dec.toString("utf8"));
}

export function readVault() {
  try {
    const useSafeStorage = isNativeSafeStorageActive();

    if (useSafeStorage) {
      const vaultFile = getVaultFile();
      const cacheKey = `es1::${vaultFile}`;
      let stat = null;
      try {
        stat = fs.statSync(vaultFile);
      } catch {
        stat = null;
      }

      if (
        stat &&
        cachedVaultObj !== null &&
        cachedVaultKey === cacheKey &&
        cachedVaultMtimeMs === stat.mtimeMs
      ) {
        return cloneVaultObj(cachedVaultObj);
      }

      if (stat) {
        const raw = fs.readFileSync(vaultFile, "utf8").trim();
        if (!raw) {
          cachedVaultKey = cacheKey;
          cachedVaultMtimeMs = stat.mtimeMs;
          cachedVaultObj = {};
          return {};
        }

        if (raw.startsWith(SAFE_STORAGE_PREFIX)) {
          const cipherBuf = Buffer.from(raw.slice(SAFE_STORAGE_PREFIX.length), "base64");
          const plainJson = nativeSafeStorage.decryptString(cipherBuf);
          const parsed = JSON.parse(plainJson);
          cachedVaultKey = cacheKey;
          cachedVaultMtimeMs = stat.mtimeMs;
          cachedVaultObj = cloneVaultObj(parsed);
          return cloneVaultObj(parsed);
        }

        // Lossless one-time migration from legacy Windows DPAPI or Linux AES-GCM vault.dat -> Electron safeStorage
        let migrated = null;
        if (process.platform === "win32") {
          migrated = JSON.parse(dpapiUnprotect(raw));
        } else if (process.platform !== "darwin") {
          migrated = readLegacyLinuxAesVault(raw);
        }
        if (migrated && typeof migrated === "object") {
          writeVault(migrated);
          if (process.platform !== "win32" && process.platform !== "darwin") {
            try {
              fs.rmSync(path.join(getSecretDir(), "master.key"), { force: true });
            } catch {
              // ignore cleanup errors
            }
          }
          return cloneVaultObj(migrated);
        }
        return {};
      }

      // Lossless one-time migration from legacy macOS `/usr/bin/security` Keychain entry -> Electron safeStorage
      if (process.platform === "darwin") {
        const legacyMac = readLegacyDarwinKeychain();
        if (legacyMac && Object.keys(legacyMac).length > 0) {
          writeVault(legacyMac);
          return cloneVaultObj(legacyMac);
        }
      }

      cachedVaultKey = cacheKey;
      cachedVaultMtimeMs = -1;
      cachedVaultObj = {};
      return {};
    }

    // Standalone Node / CLI fallback (outside Electron desktop runtime)
    if (process.platform === "darwin") {
      const darwinKey = `darwin::${KEYCHAIN_SERVICE}::${KEYCHAIN_ACCOUNT}`;
      if (cachedVaultObj !== null && cachedVaultKey === darwinKey) {
        return cloneVaultObj(cachedVaultObj);
      }
      const parsed = readLegacyDarwinKeychain() ?? {};
      cachedVaultKey = darwinKey;
      cachedVaultObj = cloneVaultObj(parsed);
      return cloneVaultObj(parsed);
    }

    const vaultFile = getVaultFile();
    let stat;
    try {
      stat = fs.statSync(vaultFile);
    } catch {
      cachedVaultKey = vaultFile;
      cachedVaultMtimeMs = -1;
      cachedVaultObj = {};
      return {};
    }

    if (
      cachedVaultObj !== null &&
      cachedVaultKey === vaultFile &&
      cachedVaultMtimeMs === stat.mtimeMs
    ) {
      return cloneVaultObj(cachedVaultObj);
    }

    const raw = fs.readFileSync(vaultFile, "utf8").trim();
    if (!raw || raw.startsWith(SAFE_STORAGE_PREFIX)) {
      cachedVaultKey = vaultFile;
      cachedVaultMtimeMs = stat.mtimeMs;
      cachedVaultObj = {};
      return {};
    }

    let parsed;
    if (process.platform === "win32") {
      parsed = JSON.parse(dpapiUnprotect(raw));
    } else {
      parsed = readLegacyLinuxAesVault(raw);
    }

    cachedVaultKey = vaultFile;
    cachedVaultMtimeMs = stat.mtimeMs;
    cachedVaultObj = cloneVaultObj(parsed);
    return cloneVaultObj(parsed);
  } catch {
    return {};
  }
}

export function writeVault(dataObj) {
  const cleanCopy = cloneVaultObj(dataObj);
  const json = JSON.stringify(cleanCopy);

  if (isNativeSafeStorageActive()) {
    const vaultFile = getVaultFile();
    const encBuf = nativeSafeStorage.encryptString(json);
    writeFileAtomicSecure(vaultFile, `${SAFE_STORAGE_PREFIX}${encBuf.toString("base64")}`);
    try {
      const stat = fs.statSync(vaultFile);
      cachedVaultKey = `es1::${vaultFile}`;
      cachedVaultMtimeMs = stat.mtimeMs;
      cachedVaultObj = cleanCopy;
    } catch {
      cachedVaultObj = null;
    }
    return;
  }

  if (process.platform === "darwin") {
    const hex = Buffer.from(json, "utf8").toString("hex");
    execFileSync("/usr/bin/security", [
      "add-generic-password",
      "-U",
      "-a",
      KEYCHAIN_ACCOUNT,
      "-s",
      KEYCHAIN_SERVICE,
      "-w",
      hex,
    ]);
    cachedVaultKey = `darwin::${KEYCHAIN_SERVICE}::${KEYCHAIN_ACCOUNT}`;
    cachedVaultObj = cleanCopy;
    return;
  }

  ensureDir();
  const vaultFile = getVaultFile();
  if (process.platform === "win32") {
    writeFileAtomicSecure(vaultFile, dpapiProtect(json));
  } else {
    const keyFile = path.join(getSecretDir(), "master.key");
    let key;
    if (fs.existsSync(keyFile)) {
      key = fs.readFileSync(keyFile);
    } else {
      key = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, key, { mode: 0o600 });
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    writeFileAtomicSecure(
      vaultFile,
      `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`,
    );
  }

  try {
    const stat = fs.statSync(vaultFile);
    cachedVaultKey = vaultFile;
    cachedVaultMtimeMs = stat.mtimeMs;
    cachedVaultObj = cleanCopy;
  } catch {
    cachedVaultObj = null;
  }
}

export function maskSecret(s) {
  const t = (s || "").trim();
  if (t.length <= 10) return "****";
  return `${t.slice(0, 6)}...${t.slice(-4)}`;
}
