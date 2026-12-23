import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSync, shareToken, writeSync } from "../src/sync.js";

const screen = (text) => JSON.stringify({ kind: "icon-companion-gm", text });

test("saves, refuses to overwrite newer work, and keeps a backup", () => {
  const folder = mkdtempSync(join(tmpdir(), "cb-sync-"));
  assert.deepEqual(readSync(folder), {});
  const first = writeSync(folder, { data: screen("one") });
  assert.deepEqual(readSync(folder), { data: screen("one"), version: first.version });
  const second = writeSync(folder, { data: screen("two"), base: first.version });
  assert.deepEqual(writeSync(folder, { data: screen("three"), base: first.version }), { conflict: true });
  assert.equal(readSync(folder).version, second.version);
  writeSync(folder, { data: screen("three"), base: first.version, force: true });
  assert.equal(readSync(folder).data, screen("three"));
  assert.equal(readFileSync(join(folder, "icon-gm-screen.backup.json"), "utf8"), screen("two"));
  assert.deepEqual(readdirSync(folder).sort(), ["icon-gm-screen.backup.json", "icon-gm-screen.json"]);
});

test("refuses anything that isn't a GM screen, and explains a missing folder", () => {
  const folder = mkdtempSync(join(tmpdir(), "cb-sync-"));
  for (const data of ["", "{}", "not json", { kind: "icon-companion-gm" }]) assert.throws(() => writeSync(folder, { data }));
  assert.deepEqual(readdirSync(folder), []);
  assert.throws(() => readSync(join(folder, "gone")), /open the sync folder/);
});

test("a bot token is pasted once and an old one never replaces a newer one", () => {
  const folder = mkdtempSync(join(tmpdir(), "cb-sync-"));
  const computer = () => {
    const memory = { remembered: "", remember: (d) => (memory.remembered = d) };
    return memory;
  };
  const [mac, pc] = [computer(), computer()];
  assert.equal(shareToken(folder, "", pc), "");
  assert.equal(shareToken(folder, "old", mac), "old");
  assert.equal(shareToken(folder, "", pc), "old");
  shareToken(folder, "old", pc);
  assert.equal(shareToken(folder, "new", mac), "new");
  assert.equal(shareToken(folder, "", computer()), "new");
  shareToken("", "x", mac);
  writeFileSync(join(folder, "icon-discord-bot-token.txt"), " new \n");
  assert.equal(shareToken(folder, "", pc), "new");
});
