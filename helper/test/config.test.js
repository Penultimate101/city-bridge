import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedFile, imageDimensions, isAllowedOrigin, tokensMatch } from "../src/config.js";

test("origin check: Forge worlds and this computer only", () => {
  assert.ok(isAllowedOrigin("https://myworld.forge-vtt.com", ""));
  assert.ok(isAllowedOrigin("https://forge-vtt.com", ""));
  assert.ok(isAllowedOrigin("http://localhost:30000", ""));
  assert.ok(isAllowedOrigin("http://127.0.0.1:30000", ""));
  assert.ok(!isAllowedOrigin("http://myworld.forge-vtt.com", ""), "plain http Forge is refused");
  assert.ok(!isAllowedOrigin("https://forge-vtt.com.evil.example", ""));
  assert.ok(!isAllowedOrigin("https://evilforge-vtt.com", ""));
  assert.ok(!isAllowedOrigin("https://example.com", ""));
  assert.ok(!isAllowedOrigin(undefined, ""));
  assert.ok(!isAllowedOrigin("null", ""));
});

test("origin check: locked to one world", () => {
  const lock = "https://myworld.forge-vtt.com/game";
  assert.ok(isAllowedOrigin("https://myworld.forge-vtt.com", lock));
  assert.ok(!isAllowedOrigin("https://otherworld.forge-vtt.com", lock));
});

test("pairing code comparison", () => {
  assert.ok(tokensMatch("abc123", "abc123"));
  assert.ok(!tokensMatch("abc124", "abc123"));
  assert.ok(!tokensMatch("abc", "abc123"));
  assert.ok(!tokensMatch(undefined, "abc123"));
});

test("files outside the maps folder are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "cb-"));
  const maps = join(root, "maps");
  mkdirSync(maps);
  writeFileSync(join(maps, "a.webp"), "x");
  writeFileSync(join(maps, "notes.txt"), "x");
  writeFileSync(join(root, "secret.png"), "x");
  symlinkSync(join(root, "secret.png"), join(maps, "link.png"));
  assert.equal(allowedFile("a.webp", "image", [maps]).mime, "image/webp");
  assert.throws(() => allowedFile(join(root, "secret.png"), "image", [maps]), /only reads files inside/);
  assert.throws(() => allowedFile("../secret.png", "image", [maps]), /only reads files inside/);
  assert.throws(() => allowedFile("link.png", "image", [maps]), /only reads files inside/);
  assert.throws(() => allowedFile("notes.txt", "image", [maps]), /Only map pictures/);
  assert.throws(() => allowedFile("a.webp", "uvtt", [maps]), /Universal VTT/);
});

test("reads PNG and JPEG sizes", () => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(1400, 16);
  png.writeUInt32BE(900, 20);
  assert.deepEqual(imageDimensions(png), { width: 1400, height: 900 });
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageDimensions(jpg), { width: 800, height: 600 });
});
