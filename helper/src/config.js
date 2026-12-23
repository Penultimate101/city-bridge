// Settings, the pairing code, the allowed maps folder and the audit log.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, join, relative, isAbsolute, resolve } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

export const DATA_DIR = process.env.CITY_BRIDGE_HOME || join(homedir(), ".city-bridge");
export const PORT = Number(process.env.CITY_BRIDGE_PORT || 31433);
export const HOST = "127.0.0.1"; // never anything else: the helper only talks to this computer

/** The world address, such as https://myworld.forge-vtt.com. When set, only that page may connect. */
export const FORGE_ADDRESS = ((v) => (v.includes("${") ? "" : v))((process.env.CITY_BRIDGE_FORGE_URL || "").trim());

/** The GM's own Discord bot. A password: never log it or send it anywhere but Discord. */
export const DISCORD_TOKEN = ((v) => (v.includes("${") ? "" : v))((process.env.CITY_BRIDGE_DISCORD_TOKEN || "").trim());

/** A folder that a cloud program copies between the GM's computers. Empty when not used. */
export const SYNC_FOLDER = ((v) => (v.includes("${") ? "" : v))((process.env.CITY_BRIDGE_SYNC || "").trim());

/** A digest of the bot token this computer last put in the sync folder. */
export const sharedToken = {
  get remembered() {
    const file = join(DATA_DIR, "shared-token");
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  },
  remember(digest) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "shared-token"), digest, { mode: 0o600 });
  },
};

/** Where the GM page lives. That page may only use the Discord side, never Foundry's. */
export const GM_PAGE_ORIGIN = "https://penultimate101.github.io";

/** Folders the helper may read map files from. Anything outside them is refused. */
export function mapsFolders() {
  const fallback = join(homedir(), "Documents", "Foundry Maps");
  const list = (process.env.CITY_BRIDGE_MAPS || "")
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes("${"));
  return list.length ? list : [fallback];
}

export function loadToken() {
  mkdirSync(DATA_DIR, { recursive: true });
  const file = join(DATA_DIR, "pairing-code");
  if (existsSync(file)) {
    const saved = readFileSync(file, "utf8").trim();
    if (saved.length >= 16) return { token: saved, file };
  }
  const token = randomBytes(18).toString("base64url");
  try {
    // "wx" fails if another helper starting at the same moment wrote one first; then use theirs.
    writeFileSync(file, token, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") return { token: readFileSync(file, "utf8").trim(), file };
    throw err;
  }
  return { token, file };
}

export function tokensMatch(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Which web pages may connect. Browsers always send an Origin header and a web page can't fake it,
 * so this stops other sites you visit from talking to the helper (the pairing code stops them too).
 */
export function isAllowedOrigin(origin, forgeAddress = FORGE_ADDRESS) {
  if (!origin || origin === "null") return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  if (local && (url.protocol === "http:" || url.protocol === "https:")) return true;
  if (url.origin === GM_PAGE_ORIGIN) return true;
  if (forgeAddress) {
    try {
      return url.origin === new URL(forgeAddress).origin;
    } catch {
      return false;
    }
  }
  return url.protocol === "https:" && (host === "forge-vtt.com" || host.endsWith(".forge-vtt.com"));
}

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
};
export const UVTT_EXT = [".dd2vtt", ".df2vtt", ".uvtt"];

export const isInside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Resolves a file the GM pointed at and checks it is inside an allowed maps folder and of an
 * allowed kind. Relative paths are taken from the first maps folder.
 */
export function allowedFile(path, kinds = "image", folders = mapsFolders()) {
  if (!folders.length) throw new Error("No maps folder is set. Set one in the City Bridge extension settings.");
  const abs = isAbsolute(path) ? path : resolve(folders[0], path);
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    throw new Error(`File not found: ${abs}`);
  }
  const ok = folders.some((f) => {
    try {
      return isInside(real, realpathSync(f));
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error(`For safety the helper only reads files inside your maps folder (${folders.join(", ")}). Move the file there first.`);
  if (!statSync(real).isFile()) throw new Error(`${real} is not a file.`);
  const ext = extname(real).toLowerCase();
  if (kinds === "image" && !MIME[ext]) throw new Error(`Only map pictures and videos can be uploaded (${Object.keys(MIME).join(", ")}).`);
  if (kinds === "uvtt" && !UVTT_EXT.includes(ext)) throw new Error(`Expected a Universal VTT file (${UVTT_EXT.join(", ")}).`);
  return { path: real, ext, mime: MIME[ext] };
}

/** Width and height from an image's first bytes (PNG, JPEG, GIF, WebP), or null. */
export function imageDimensions(buf) {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 10 && buf.toString("ascii", 0, 3) === "GIF") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** One line per tool call. Picture data is left out; scripts are kept in full. */
export function audit(entry) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const safe = JSON.stringify(entry, (k, v) => (k === "base64" || k === "image" ? (typeof v === "string" ? `[${v.length} chars]` : v) : v));
    const limit = entry?.tool === "run_script" ? 50000 : 4000;
    appendFileSync(join(DATA_DIR, "audit.log"), `${safe.length > limit ? safe.slice(0, limit) + "…" : safe}\n`);
  } catch {
    // logging must never break a tool
  }
}
