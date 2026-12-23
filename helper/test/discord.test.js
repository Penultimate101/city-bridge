// The Discord side without Discord: a fake gateway and API, a real helper, and a fake GM page.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

process.env.CITY_BRIDGE_HOME = mkdtempSync(join(tmpdir(), "cb-home-"));
const { FoundryBridge } = await import("../src/bridge.js");
const { GM_PAGE_ORIGIN } = await import("../src/config.js");
const { simplify } = await import("../src/discord.js");
const { rollPool } = await import("../src/rolls.js");

const PAIRING = "pairing-code-for-tests";
const TOKEN = "made.up.token";
const CHANNEL = "111111111111111111";
const OTHER = "222222222222222222";
const raw = (n, over = {}) => ({ id: `33333333333333${String(n).padStart(4, "0")}`, channel_id: CHANNEL, timestamp: "2026-01-01T20:00:00Z", content: `line ${n}`, author: { id: "444444444444444444", username: "sam" }, ...over });

// ---------- a stand-in for Discord ----------
const seen = { identify: [], resume: [], gets: [], posts: [], answers: [], removed: [] };
let closeWith = 0;
let gatewaySocket;
const gatewayServer = new WebSocketServer({ port: 0, host: "127.0.0.1" });
gatewayServer.on("connection", (ws) => {
  gatewaySocket = ws;
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 200 } }));
  ws.on("message", (data) => {
    const { op, d } = JSON.parse(data);
    if (op === 1) ws.send(JSON.stringify({ op: 11 }));
    if (op === 2) {
      seen.identify.push(d);
      if (closeWith) return ws.close(closeWith);
      ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: gateway, user: { username: "Table bot", id: "999999999999999999" }, application: { id: "888888888888888888" } } }));
    }
    if (op === 6) {
      seen.resume.push(d);
      ws.send(JSON.stringify({ op: 0, s: d.seq + 1, t: "RESUMED", d: {} }));
    }
  });
});
await new Promise((done) => gatewayServer.once("listening", done));
const gateway = `ws://127.0.0.1:${gatewayServer.address().port}`;
let history = [];
const apiServer = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.method === "DELETE") return seen.removed.push(url.pathname), res.writeHead(204).end();
  if (url.pathname.endsWith("/callback")) return seen.answers.push(JSON.parse(body)), res.writeHead(204).end();
  if (req.method === "POST") return seen.posts.push(JSON.parse(body)), res.end(JSON.stringify({ id: `7777777777777777${10 + seen.posts.length}` }));
  seen.gets.push({ path: url.pathname, auth: req.headers.authorization });
  if (url.pathname.includes(OTHER)) return res.writeHead(403).end("{}");
  const after = BigInt(url.searchParams.get("after"));
  const page = history.filter((m) => BigInt(m.id) > after).slice(0, Number(url.searchParams.get("limit")));
  res.end(JSON.stringify(page.reverse()));
}).listen(0, "127.0.0.1");
await new Promise((done) => apiServer.once("listening", done));
const event = (t, d, s = 5) => gatewaySocket.send(JSON.stringify({ op: 0, s, t, d }));

const until = async (check) => {
  for (let i = 0; i < 150; i++) {
    const value = check();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error("waited too long");
};
const bridges = [];
function helper(port, discordToken = TOKEN) {
  const bridge = new FoundryBridge({ host: "127.0.0.1", port, token: PAIRING, forgeAddress: "https://myworld.forge-vtt.com", discord: { discordToken, gateway, api: `http://127.0.0.1:${apiServer.address().port}` } });
  bridge.start();
  bridges.push(bridge);
  return bridge;
}
async function page(port, { code = PAIRING, type = "table-hello", origin = GM_PAGE_ORIGIN } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  const got = [];
  ws.on("message", (data) => got.push(JSON.parse(data)));
  await new Promise((done) => ws.once("open", done));
  ws.send(JSON.stringify({ type, token: code }));
  await until(() => got.length);
  return { ws, got, send: (msg) => ws.send(JSON.stringify(msg)) };
}
after(() => {
  for (const b of bridges) b.stop();
  gatewayServer.close();
  apiServer.close();
  for (const ws of gatewayServer.clients) ws.terminate();
});

test("messages are reduced to readable text", () => {
  const m = simplify(raw(1, {
    content: "<@55> look <:skull:99>",
    mentions: [{ id: "55", username: "kim", member: { nick: "Mara" } }],
    embeds: [{ title: "Roll", description: "2d6 (**5**, 1)", fields: [{ name: "Total", value: "6" }] }],
    attachments: [{ filename: "map.png" }],
    member: { nick: "Sam at the table" },
  }));
  assert.equal(m.text, "@Mara look :skull:\nRoll\n2d6 (**5**, 1)\nTotal: 6");
  assert.equal(m.who, "Sam at the table");
  assert.deepEqual(m.files, ["map.png"]);
  assert.deepEqual(m.mentions, [{ id: "55", name: "Mara" }]);
});

test("the GM page gets its channels' messages, and only those", async () => {
  const bridge = helper(31511);
  const p = await page(31511);
  assert.equal(p.got[0].type, "table-welcome");
  await until(() => p.got.some((m) => m.type === "discord" && m.state === "on" && m.name === "Table bot"));
  assert.equal(seen.identify[0].token, TOKEN);
  assert.equal(seen.identify[0].intents, 33281);

  history = Array.from({ length: 130 }, (_, i) => raw(i + 1));
  p.send({ type: "watch", channels: [{ id: CHANNEL, after: raw(10).id }, { id: OTHER, after: raw(1).id }, { id: "../users/@me", after: raw(1).id }] });
  await until(() => p.got.some((m) => m.type === "channel-problem"));
  const missed = p.got.filter((m) => m.type === "message").map((m) => m.message.text);
  assert.deepEqual(missed, Array.from({ length: 120 }, (_, i) => `line ${i + 11}`), "all missed lines, oldest first");
  assert.ok(seen.gets.every((g) => g.auth === `Bot ${TOKEN}` && !g.path.includes("users")));

  p.got.length = 0;
  event("MESSAGE_CREATE", raw(200, { channel_id: OTHER.replace("2", "9") }));
  event("MESSAGE_CREATE", raw(201));
  event("MESSAGE_UPDATE", raw(201, { content: "preview loaded" }));
  event("MESSAGE_UPDATE", raw(201, { content: "fixed", edited_timestamp: "2026-01-01T20:01:00Z" }));
  event("MESSAGE_DELETE", { id: raw(201).id, channel_id: CHANNEL });
  await until(() => p.got.some((m) => m.type === "delete"));
  assert.deepEqual(p.got.map((m) => [m.type, m.message?.text ?? m.ids[0]]), [["message", "line 201"], ["edit", "fixed"], ["delete", raw(201).id]]);
  assert.ok(!JSON.stringify(p.got).includes(TOKEN));
  event("MESSAGE_CREATE", raw(202, { author: { id: "999999999999999999", username: "Table bot" } }));
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(p.got.length, 3, "the bot's own posts aren't sent back");
  assert.equal(bridge.tableState.pages, 1);

  // A dropped connection picks up where it left off.
  gatewaySocket.terminate();
  await until(() => seen.resume.length);
  assert.deepEqual([seen.resume[0].session_id, seen.resume[0].seq], ["s1", 5]);
  await until(() => bridge.tableState.discord.state === "on");
});

test("dice pools follow ICON", () => {
  const rolling = (...dice) => () => dice.shift();
  assert.equal(rollPool(2, rolling(3, 5)).outcome, "partial");
  assert.equal(rollPool(1, rolling(6)).outcome, "success");
  assert.equal(rollPool(3, rolling(6, 1, 6)).outcome, "critical");
  assert.deepEqual(rollPool(0, rolling(6, 2)), { dice: [6, 2], outcome: "fail" });
  assert.equal(rollPool(0, rolling(6, 6)).outcome, "success", "0 dice can't be critical");
});

test("players roll with the button, once each", async () => {
  helper(31514);
  const p = await page(31514);
  await until(() => p.got.some((m) => m.state === "on"));
  p.send({ type: "watch", channels: [{ id: CHANNEL }] });
  const ask = { type: "ask", channel: CHANNEL, content: "roll **Sneak**", action: "Sneak", people: ["Mara", "Finn"], outcomes: { fail: "Fail", partial: "Cost", success: "Success", critical: "Critical" } };
  p.send({ ...ask, ref: "no", channel: OTHER });
  p.send({ ...ask, ref: "yes" });
  const done = await until(() => p.got.find((m) => m.ref === "yes"));
  assert.match(p.got.find((m) => m.ref === "no").why, /Connect this channel/);
  assert.equal(seen.posts[0].components[0].components[0].label, "Roll");
  assert.deepEqual(seen.posts[0].allowed_mentions, { parse: [] });

  const press = async (custom_id, message = "1") => {
    const n = seen.answers.length;
    event("INTERACTION_CREATE", { id: "5", token: "t", type: 3, data: { custom_id }, message: { id: message }, member: { nick: "Sam", user: { id: "444444444444444444" } } });
    return until(() => seen.answers[n]);
  };
  const who = await press("roll", done.id);
  assert.equal(who.type, 4);
  assert.equal(who.data.flags, 64, "only the player sees the questions");
  const finn = who.data.components[0].components[1];
  assert.equal(finn.label, "Finn");
  const dice = await press(finn.custom_id);
  assert.equal(dice.data.components.flatMap((r) => r.components).length, 10);
  await press(dice.data.components[0].components[3].custom_id);
  const rolled = await until(() => p.got.find((m) => m.type === "rolled"));
  assert.deepEqual([rolled.prompt, rolled.name, rolled.pool, rolled.dice.length, rolled.user], [done.id, "Finn", 3, 3, "444444444444444444"]);
  const result = await until(() => seen.posts[1]);
  assert.match(result.content, /^🎲 \*\*Finn\*\* rolled \*\*Sneak\*\*: \d, \d, \d\. \*\*(Fail|Cost|Success|Critical)\*\*$/);
  assert.match((await press(finn.custom_id)).data.content, /already rolled/);
  assert.match((await press("roll", "123")).data.content, /closed/);

  p.send({ type: "remove", ref: "r", channel: CHANNEL, id: raw(1).id });
  p.send({ type: "remove", ref: "r2", channel: CHANNEL, id: done.id });
  await until(() => p.got.find((m) => m.ref === "r2"));
  assert.ok(p.got.find((m) => m.ref === "r").why);
  assert.deepEqual(seen.removed, [`/channels/${CHANNEL}/messages/${done.id}`]);
});

test("the GM page can't pose as Foundry, and needs the pairing code", async () => {
  helper(31512, "");
  assert.equal((await page(31512, { type: "hello" })).got[0].type, "rejected");
  assert.equal((await page(31512, { code: "wrong" })).got[0].type, "rejected");
  const p = await page(31512);
  assert.equal(p.got[0].discord.state, "no-token");
  p.send({ type: "request", id: "1", action: "script.run", params: {} });
  p.send({ type: "watch", channels: "nonsense" });
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(p.got.length, 1);
});

test("a missing Discord setting is explained and not retried", async () => {
  closeWith = 4014;
  const before = seen.identify.length;
  const bridge = helper(31513);
  await page(31513);
  await until(() => bridge.tableState.discord.state === "failed");
  assert.match(bridge.tableState.discord.why, /Message Content Intent/);
  await new Promise((done) => setTimeout(done, 1200));
  assert.equal(seen.identify.length, before + 1);
  closeWith = 0;
});
