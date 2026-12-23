// Keeps the GM screen in a folder the GM picks, such as one inside Google Drive, so another computer
// with the same folder can pick it up. The cloud program does the copying between computers.
//
// The file holds webhook links, and the bot token is stored beside it, so the folder must stay
// private. Only these fixed file names are ever read or written.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "icon-gm-screen.json";
const BACKUP = "icon-gm-screen.backup.json";
const TOKEN_FILE = "icon-discord-bot-token.txt";
const KIND = "icon-companion-gm";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 50 * 1024 * 1024;

const digest = (text) => createHash("sha256").update(text).digest("hex");

function check(folder) {
  let ok = false;
  try {
    ok = statSync(folder).isDirectory();
  } catch {
    // not there, or no permission
  }
  if (!ok) throw new Error("City Bridge can't open the sync folder. Check that Google Drive is running, and pick the folder again in the extension settings.");
}

function replaceFile(path, text) {
  const draft = `${path}.part`;
  try {
    writeFileSync(draft, text, { mode: 0o600 });
    renameSync(draft, path);
  } catch {
    try {
      unlinkSync(draft);
    } catch {
      // nothing was written
    }
    throw new Error("City Bridge couldn't write to the sync folder.");
  }
}

/** The saved GM screen as {data, version}, or {} when there is none yet. */
export function readSync(folder) {
  check(folder);
  const path = join(folder, FILE);
  if (!existsSync(path)) return {};
  let data;
  try {
    data = readFileSync(path, "utf8");
  } catch {
    throw new Error("City Bridge couldn't read the file in the sync folder. Google Drive may still be downloading it.");
  }
  return { data, version: digest(data) };
}

/**
 * Save the GM screen. `base` is the version the page last loaded or saved; when the file has moved
 * on since, nothing is written and {conflict: true} comes back, unless `force` is set.
 */
export function writeSync(folder, { data, base, force = false }) {
  if (typeof data !== "string" || Buffer.byteLength(data) > MAX_BYTES) throw new Error("The GM screen is too big to save.");
  let kind;
  try {
    kind = JSON.parse(data).kind;
  } catch {
    // refused below
  }
  if (kind !== KIND) throw new Error("That isn't a GM screen.");
  const now = readSync(folder);
  const version = digest(data);
  if (now.version === version) return { version };
  if (now.version && now.version !== base && !force) return { conflict: true };
  const path = join(folder, FILE);
  const backup = join(folder, BACKUP);
  if (now.version && (force || !existsSync(backup) || Date.now() - statSync(backup).mtimeMs > DAY_MS)) {
    copyFileSync(path, backup);
  }
  replaceFile(path, data);
  return { version };
}

/**
 * The bot token to use. One pasted on this computer wins, and is shared through the folder when it is
 * new here. `remembered` and `remember` keep a digest of the last one shared, so an old token left on
 * a second computer never replaces a newer one.
 */
export function shareToken(folder, own, { remembered, remember }) {
  if (!folder) return own;
  const path = join(folder, TOKEN_FILE);
  try {
    check(folder);
    if (!own) return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
    if (!existsSync(path) || remembered !== digest(own)) {
      replaceFile(path, own);
      remember(digest(own));
    }
  } catch {
    // the token still works on this computer
  }
  return own;
}
