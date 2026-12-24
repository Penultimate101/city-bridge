// City Bridge: connects the GM's browser to the City Bridge helper on the same computer, so Claude
// can build scenes and content in this world.
//
// The connection and retry logic follows joemasar/foundry-mcp (MIT, see THIRD_PARTY_NOTICES.md).
//
// Safety rules enforced here, not in the helper:
// - Only a GM connects, only when "Connect to Claude" is ticked in this browser, and only the
//   primary GM if several are logged in. Players' browsers never open a connection.
// - The pairing code is a client setting: it lives only in this browser and is never sent to players.
// - Every action is labelled read, write or script. Script actions run only while "Allow scripts"
//   is ticked, and that setting switches itself off every time Foundry loads.

import { MODULE_ID, handlers as sceneHandlers } from "./handlers.js";
import { endFight, fightHandlers, startFightNews } from "./fight.js";

const handlers = { ...sceneHandlers, ...fightHandlers };

const loc = (key) => game.i18n.localize(`CITYBRIDGE.${key}`);
const setting = (key) => game.settings.get(MODULE_ID, key);

let socket = null;
let retryTimer = null;
let retryDelay = 2000;
let wasConnected = false;
let stopped = false;

function shouldConnect() {
  if (!game.user.isGM || !setting("enabled") || !setting("token")) return false;
  const activeGM = game.users.activeGM;
  return !activeGM || activeGM.isSelf;
}

function scheduleRetry() {
  if (stopped || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30000);
}

function disconnect() {
  stopped = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  socket?.close();
  socket = null;
}

function connect() {
  if (!shouldConnect()) return;
  stopped = false;
  if (socket && socket.readyState <= WebSocket.OPEN) return;

  let ws;
  try {
    ws = new WebSocket(setting("serverUrl"));
  } catch (err) {
    console.error(`${MODULE_ID} | bad helper address`, err);
    return;
  }
  socket = ws;

  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        type: "hello",
        token: setting("token"),
        world: game.world.title,
        worldId: game.world.id,
        system: game.system.id,
        systemVersion: game.system.version,
        foundryVersion: game.version,
        moduleVersion: game.modules.get(MODULE_ID)?.version,
        user: game.user.name,
      }),
    );
  });

  ws.addEventListener("message", async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "welcome") {
      retryDelay = 2000;
      wasConnected = true;
      ui.notifications.info(loc("Connected"));
      return;
    }
    if (msg.type === "rejected") {
      ui.notifications.error(loc("Rejected"));
      stopped = true;
      return;
    }
    if (msg.type !== "request") return;

    const reply = (payload) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "response", id: msg.id, ...payload }));
    };
    const entry = handlers[msg.action];
    if (!entry) return reply({ ok: false, error: `Unknown action "${msg.action}". The module and helper versions may not match; update both.` });
    if (entry.access === "script" && !setting("allowScripts")) {
      return reply({
        ok: false,
        error: "Scripts are off. Ask the GM to tick 'Allow scripts (this session only)' in City Bridge's module settings if they want this, or use the regular tools.",
      });
    }
    try {
      const result = await entry.run(msg.params ?? {});
      reply({ ok: true, result: result ?? null });
    } catch (err) {
      console.error(`${MODULE_ID} | ${msg.action} failed`, err);
      reply({ ok: false, error: err?.message ?? String(err) });
    }
  });

  ws.addEventListener("close", () => {
    if (socket === ws) {
      socket = null;
      endFight(); // the helper starts it again when it's back
    }
    if (wasConnected && !stopped) ui.notifications.warn(loc("Disconnected"));
    wasConnected = false;
    scheduleRetry();
  });
  ws.addEventListener("error", () => {
    // The close event follows and schedules a retry. No helper running is normal when Claude is closed.
  });
}

function reconnect() {
  disconnect();
  retryDelay = 2000;
  connect();
}

Hooks.once("init", () => {
  const register = (key, label, options) =>
    game.settings.register(MODULE_ID, key, {
      name: `CITYBRIDGE.${label}`,
      hint: `CITYBRIDGE.${label}Hint`,
      scope: "client", // stored only in this browser, never sent to players
      config: true,
      ...options,
    });
  register("enabled", "Enabled", { type: Boolean, default: false, onChange: reconnect });
  register("serverUrl", "ServerUrl", { type: String, default: "ws://127.0.0.1:31433", onChange: reconnect });
  register("token", "Token", { type: String, default: "", onChange: reconnect });
  register("allowScripts", "AllowScripts", {
    type: Boolean,
    default: false,
    onChange: (on) => (on ? ui.notifications.warn(loc("ScriptsOn"), { permanent: true }) : ui.notifications.info(loc("ScriptsOff"))),
  });
  // The current batch that new things are tagged with, so "undo" can find them. World scope so it
  // survives reloads; it holds only a name and a timestamp.
  game.settings.register(MODULE_ID, "batch", { scope: "world", config: false, type: Object, default: {} });
  game.settings.register(MODULE_ID, "batches", { scope: "world", config: false, type: Array, default: [] });
});

Hooks.once("ready", async () => {
  if (!game.user.isGM) return;
  // Scripts never stay on across a reload.
  if (setting("allowScripts")) await game.settings.set(MODULE_ID, "allowScripts", false);
  game.modules.get(MODULE_ID).api = {
    reconnect,
    disconnect,
    get connected() {
      return socket?.readyState === WebSocket.OPEN;
    },
  };
  startFightNews((event, data) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "event", event, ...data }));
  });
  connect();
});

Hooks.on("userConnected", () => {
  if (!game.user.isGM) return;
  if (shouldConnect()) connect();
  else if (socket) disconnect();
});
