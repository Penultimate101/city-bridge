// End to end without Foundry: a fake GM browser connects over a real WebSocket, and an MCP client
// calls the tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const home = mkdtempSync(join(tmpdir(), "cb-home-"));
const maps = mkdtempSync(join(tmpdir(), "cb-maps-"));
process.env.CITY_BRIDGE_HOME = home;
process.env.CITY_BRIDGE_MAPS = maps;
process.env.CITY_BRIDGE_PORT = "31499";

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { FoundryBridge } = await import("../src/bridge.js");
const { loadToken } = await import("../src/config.js");
const { registerTools } = await import("../src/tools.js");

const { token, file } = loadToken();
const bridge = new FoundryBridge({ host: "127.0.0.1", port: 31499, token, forgeAddress: "" });
bridge.start();
const server = new McpServer({ name: "test", version: "0" });
registerTools(server, bridge, { token, tokenFile: file });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const client = new Client({ name: "t", version: "0" });
await client.connect(b);

const calls = [];
function fakeFoundry(origin, code, answers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:31499", { origin });
    ws.on("unexpected-response", (_req, res) => resolve({ refused: res.statusCode }));
    ws.on("error", () => {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token: code, world: "Test World", system: "icon-system", systemVersion: "1.16.15", foundryVersion: "14.370", user: "Gamemaster" })));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "welcome" || msg.type === "rejected") resolve({ ws, type: msg.type });
      if (msg.type === "request") {
        calls.push(msg);
        const result = answers[msg.action]?.(msg.params) ?? { ok: true };
        ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result }));
      }
    });
  });
}
const callTool = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { ...res, json: res.content[0].type === "text" && !res.isError ? JSON.parse(res.content[0].text) : res.content[0].text };
};

test("status before Foundry connects gives the pairing code", async () => {
  const s = await callTool("foundry_status");
  assert.equal(s.json.connected, false);
  assert.equal(s.json.pairingCode, token);
});

test("another website is refused before it can say anything", async () => {
  const r = await fakeFoundry("https://evil.example", token);
  assert.equal(r.refused, 403);
});

test("a wrong pairing code is refused", async () => {
  const r = await fakeFoundry("https://myworld.forge-vtt.com", "wrong-code-wrong-code");
  assert.equal(r.type, "rejected");
  assert.equal(bridge.connected, false);
});

test("tools reach Foundry once paired", async () => {
  const r = await fakeFoundry("https://myworld.forge-vtt.com", token, {
    status: () => ({ world: "Test World", scriptsAllowed: false }),
    "walls.add": (p) => ({ created: p.walls.length }),
  });
  assert.equal(r.type, "welcome");
  const s = await callTool("foundry_status");
  assert.equal(s.json.connected, true);
  assert.equal(s.json.world, "Test World");
  assert.equal(s.json.pairingCode, undefined, "code not repeated once connected");

  const built = await callTool("build_rooms", { rooms: [{ x: 0, y: 0, w: 3, h: 3 }], openings: [{ x: 1, y: 2, side: "s" }], originX: 2, originY: 1 });
  assert.equal(built.json.created, 6);
  const sent = calls.find((c) => c.action === "walls.add");
  assert.equal(sent.params.units, "grid");
  assert.ok(sent.params.walls.some((w) => w.type === "door" && w.points.join() === "3,4,4,4"));
});

test("uploads only read from the maps folder", async () => {
  const outside = join(home, "secret.png");
  writeFileSync(outside, "x");
  const res = await callTool("upload_map", { localPath: outside });
  assert.ok(res.isError);
  assert.match(res.json, /only reads files inside/);
  assert.ok(!calls.some((c) => c.action === "files.upload"));
});

test("Universal VTT import uploads the picture, makes the scene, adds walls and lights", async () => {
  const png = Buffer.alloc(32);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(1000, 16);
  png.writeUInt32BE(800, 20);
  const uvtt = {
    format: 0.3,
    resolution: { map_origin: { x: 0, y: 0 }, map_size: { x: 10, y: 8 }, pixels_per_grid: 100 },
    line_of_sight: [[{ x: 0, y: 0 }, { x: 10, y: 0 }]],
    portals: [{ bounds: [{ x: 4, y: 8 }, { x: 5, y: 8 }], closed: true }],
    lights: [{ position: { x: 3, y: 4 }, range: 6, intensity: 1, color: "ffffffff" }],
    image: png.toString("base64") + "A".repeat(200),
  };
  writeFileSync(join(maps, "market.dd2vtt"), JSON.stringify(uvtt));
  calls.length = 0;
  const r2 = await fakeFoundry("https://myworld.forge-vtt.com", token, {
    "files.upload": (p) => ({ path: `city-bridge/maps/${p.fileName}` }),
    "scene.create": (p) => ({ uuid: "Scene.abc", name: p.name, grid: { size: p.gridSize } }),
    "walls.add": (p) => ({ created: p.walls.length }),
    "lights.add": (p) => ({ created: p.lights.length }),
  });
  assert.equal(r2.type, "welcome");
  const res = await callTool("import_universal_vtt", { localPath: "market.dd2vtt", sceneName: "Night Market" });
  assert.equal(res.isError, undefined, res.json);
  assert.equal(res.json.scene, "Night Market");
  assert.equal(res.json.gridSize, 100);
  assert.deepEqual(calls.map((c) => c.action), ["files.upload", "scene.create", "walls.add", "lights.add"]);
  assert.equal(calls[2].params.units, "image");
  r2.ws.close();
});

test("audit log records calls", async () => {
  const { readFileSync } = await import("node:fs");
  const log = readFileSync(join(home, "audit.log"), "utf8");
  assert.match(log, /"tool":"build_rooms"/);
  assert.doesNotMatch(log, /iVBORw0KGgo/, "no picture data in the log");
});

test.after(async () => {
  await client.close();
  bridge.stop();
});

test("a second Claude window shares the connection, and takes over when the first closes", async (t) => {
  const { FoundryBridge: FB } = await import("../src/bridge.js");
  const port = 31498;
  const first = new FB({ host: "127.0.0.1", port, token, forgeAddress: "" });
  first.start();
  await new Promise((r) => setTimeout(r, 200));
  const second = new FB({ host: "127.0.0.1", port, token, forgeAddress: "" });
  second.start();
  t.after(() => {
    first.stop();
    second.stop();
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(first.mode, "owner");
  assert.equal(second.mode, "peer");
  assert.equal(second.connected, false);

  const browser = (answer) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "https://myworld.forge-vtt.com" });
      ws.on("error", () => {});
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, world: "W" })));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw);
        if (m.type === "welcome") resolve(ws);
        if (m.type === "request") ws.send(JSON.stringify({ type: "response", id: m.id, ok: true, result: answer(m) }));
      });
    });
  const b1 = await browser((m) => ({ via: "first", action: m.action }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(second.connected, true, "peer hears that Foundry connected");
  assert.equal(second.info.world, "W");
  assert.deepEqual(await second.request("status"), { via: "first", action: "status" });

  // A program without the pairing code can't join as a peer.
  const intruder = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on("open", () => ws.send(JSON.stringify({ type: "peer-hello", token: "nope" })));
    ws.on("message", (raw) => resolve(JSON.parse(raw).type));
  });
  assert.equal(intruder, "rejected");

  // A browser page can't pretend to be a peer.
  const pagePeer = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "https://myworld.forge-vtt.com" });
    ws.on("open", () => ws.send(JSON.stringify({ type: "peer-hello", token })));
    ws.on("message", (raw) => resolve(JSON.parse(raw).type));
  });
  assert.equal(pagePeer, "rejected");

  // First window closes: the second takes the port and the browser reconnects to it.
  b1.close();
  first.stop();
  for (let i = 0; i < 40 && second.mode !== "owner"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(second.mode, "owner");
  const b2 = await browser(() => ({ via: "second" }));
  assert.deepEqual(await second.request("status"), { via: "second" });
  b2.close();
  second.stop();
});
