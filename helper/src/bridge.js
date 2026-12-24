// The connection between this helper and the City Bridge module in the GM's browser.
// The browser dials in (a web page can't accept connections), proves itself with the pairing code,
// and then answers requests. Structure follows joemasar/foundry-mcp (MIT, see THIRD_PARTY_NOTICES.md),
// with an added check on which web page is connecting.
//
// Several Claude windows can each start a helper (the desktop app's chat, its Code tab, Claude Code).
// Only one can own the port. The first becomes the owner and holds the browser connection; the
// others join it as peers and pass their requests through it. If the owner closes, a peer takes over.

import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { GM_PAGE_ORIGIN, isAllowedOrigin, tokensMatch } from "./config.js";
import { Table } from "./table.js";

const log = (...args) => console.error("[city-bridge]", ...args);
const send = (ws, msg) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

export class FoundryBridge {
  /** @param {{host:string, port:number, token:string, forgeAddress?:string, discord?:{discordToken?:string, syncFolder?:string, api?:string, gateway?:string}}} opts */
  constructor({ host, port, token, forgeAddress, discord }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.forgeAddress = forgeAddress;
    this.mode = "starting"; // "owner", "peer" or "starting"
    this.client = undefined; // owner: the Foundry browser
    this.peers = new Set(); // owner: other helpers
    this.owner = undefined; // peer: socket to the owner
    this.peerState = undefined; // peer: what the owner last said
    this._info = undefined;
    this._lastRejection = undefined;
    this.pending = new Map();
    this.listenError = undefined;
    this.peerFailures = 0;
    this.stopped = false;
    this.table = new Table({ ...discord, send, foundry: (...args) => this.request(...args), onChange: () => this.broadcastState() }); // owner: the GM page and its Discord bot
  }

  start() {
    this.listen();
    this.heartbeat = setInterval(() => {
      if (this.client?.readyState === WebSocket.OPEN) this.client.ping();
      for (const p of [...this.peers, ...this.table.clients.keys()]) if (p.readyState === WebSocket.OPEN) p.ping();
    }, 20_000);
  }

  // ---------- owner ----------

  listen() {
    if (this.stopped) return;
    const wss = new WebSocketServer({
      host: this.host,
      port: this.port,
      maxPayload: 150 * 1024 * 1024,
      // Browsers always send an Origin header and pages can't fake it. No Origin means another
      // program on this computer, which may only join as a peer helper (and needs the pairing code).
      verifyClient: ({ origin }, done) => {
        if (!origin || isAllowedOrigin(origin, this.forgeAddress)) return done(true);
        this.lastRejection = `a page at ${origin} tried to connect and was refused`;
        log(this._lastRejection);
        done(false, 403, "Origin not allowed");
      },
    });
    wss.on("listening", () => {
      this.mode = "owner";
      this.listenError = undefined;
      this.peerFailures = 0;
      log(`waiting for Foundry on ws://${this.host}:${this.port}`);
    });
    wss.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        wss.close();
        if (this.wss === wss) this.wss = undefined;
        this.joinOwner();
        return;
      }
      this.listenError = `Could not open the helper's port: ${err.message}`;
      log(this.listenError);
    });
    wss.on("connection", (ws, req) => this.onConnection(ws, req));
    this.wss = wss;
  }

  onConnection(ws, req) {
    let role = null;
    const origin = req.headers.origin;
    const helloTimer = setTimeout(() => {
      if (!role) ws.close(4001, "No hello received");
    }, 10_000);
    const refuse = (why, code = 4003) => {
      this.lastRejection = why;
      log(why);
      send(ws, { type: "rejected", reason: why });
      ws.close(code, "Refused");
    };

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!role) {
        if (!tokensMatch(msg.token, this.token)) return refuse(origin ? `a page at ${origin} used the wrong pairing code` : "a program on this computer used the wrong pairing code");
        clearTimeout(helloTimer);
        if (msg.type === "table-hello" && origin) {
          role = "table";
          log(`GM page connected at ${origin}`);
          this.table.join(ws);
          return;
        }
        if (msg.type === "hello" && origin && origin !== GM_PAGE_ORIGIN) {
          role = "foundry";
          if (this.client && this.client !== ws) this.client.close(4000, "Replaced by a newer connection");
          this.client = ws;
          this._info = {
            world: msg.world,
            worldId: msg.worldId,
            system: `${msg.system} ${msg.systemVersion}`,
            foundry: msg.foundryVersion,
            module: msg.moduleVersion,
            user: msg.user,
            address: origin,
            connectedAt: new Date().toISOString(),
          };
          send(ws, { type: "welcome" });
          log(`Foundry connected: "${msg.world}" at ${origin}`);
          this.broadcastState();
          this.table.foundryChanged(true);
          return;
        }
        if (msg.type === "peer-hello" && !origin) {
          role = "peer";
          this.peers.add(ws);
          send(ws, { type: "peer-welcome", ...this.state() });
          log(`another Claude window joined (${this.peers.size} sharing)`);
          return;
        }
        return refuse("a connection said the wrong hello");
      }

      if (role === "table") {
        this.table.receive(ws, msg);
        return;
      }

      if (role === "foundry" && msg.type === "response" && typeof msg.id === "string") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? "Unknown error in Foundry"));
        return;
      }

      if (role === "foundry" && msg.type === "event") {
        this.table.fight.hear(msg).catch((err) => log("couldn't post news of the fight:", err.message));
        return;
      }

      if (role === "peer" && msg.type === "request" && typeof msg.id === "string") {
        this.request(msg.action, msg.params, msg.timeoutMs).then(
          (result) => send(ws, { type: "response", id: msg.id, ok: true, result }),
          (err) => send(ws, { type: "response", id: msg.id, ok: false, error: err?.message ?? String(err) }),
        );
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (role === "peer") this.peers.delete(ws);
      if (role === "table") this.table.leave(ws);
      if (role === "foundry" && this.client === ws) {
        this.client = undefined;
        this._info = undefined;
        log("Foundry disconnected");
        this.rejectAll("Foundry disconnected before answering");
        this.broadcastState();
        this.table.foundryChanged(false);
      }
    });
    ws.on("error", (err) => log("socket error:", err.message));
  }

  state() {
    return { type: "state", connected: this.connected, info: this.info, lastRejection: this.lastRejection, table: this.tableState };
  }

  broadcastState() {
    const s = this.state();
    for (const p of this.peers) send(p, s);
  }

  // ---------- peer ----------

  joinOwner() {
    if (this.stopped) return;
    this.mode = "peer";
    let welcomed = false;
    const ws = new WebSocket(`ws://${this.host}:${this.port}`);
    this.owner = ws;
    ws.on("open", () => send(ws, { type: "peer-hello", token: this.token }));
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "peer-welcome" || msg.type === "state") {
        if (!welcomed) log("sharing the Foundry connection held by another Claude window");
        welcomed = true;
        this.peerFailures = 0;
        this.listenError = undefined;
        this.peerState = msg;
      } else if (msg.type === "rejected") {
        this.listenError = `Port ${this.port} is held by a City Bridge helper with a different pairing code, or by another program. Close other copies, or change the port.`;
      } else if (msg.type === "response" && typeof msg.id === "string") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? "Unknown error in Foundry"));
      }
    });
    ws.on("close", () => {
      if (this.owner === ws) this.owner = undefined;
      this.peerState = undefined;
      this.rejectAll("The Claude window holding the Foundry connection closed. Try again in a moment.");
      if (this.stopped) return;
      if (!welcomed) {
        this.peerFailures++;
        if (this.peerFailures >= 3 && !this.listenError) {
          this.listenError = `Port ${this.port} is in use by another program that isn't a City Bridge helper. Close it, or change the port.`;
        }
      }
      // The owner may have gone: try to take over the port, else join whoever has it.
      setTimeout(() => this.listen(), Math.min(1000 * 2 ** Math.min(this.peerFailures, 4), 15_000) + Math.random() * 500);
    });
    ws.on("error", () => {
      // close follows
    });
  }

  // ---------- shared ----------

  get connected() {
    if (this.mode === "peer") return !!this.peerState?.connected;
    return this.client?.readyState === WebSocket.OPEN;
  }

  get tableState() {
    return this.mode === "peer" ? this.peerState?.table : this.table.state;
  }

  get info() {
    return this.mode === "peer" ? this.peerState?.info : this._info;
  }

  get lastRejection() {
    return this.mode === "peer" ? this.peerState?.lastRejection : this._lastRejection;
  }

  set lastRejection(v) {
    this._lastRejection = v;
    this.broadcastState();
  }

  rejectAll(message) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
      this.pending.delete(id);
    }
  }

  request(action, params = {}, timeoutMs = 60_000) {
    if (this.listenError) return Promise.reject(new Error(this.listenError));
    const target = this.mode === "peer" ? this.owner : this.client;
    if (!this.connected || target?.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(
          "Foundry is not connected. Open the world in Chrome or Edge, log in as the GM, and check that City Bridge is enabled with 'Connect to Claude' ticked and the right pairing code. Use foundry_status for details.",
        ),
      );
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      // A peer waits a little longer than the owner, so the owner's own timeout message wins.
      const wait = this.mode === "peer" ? timeoutMs + 5_000 : timeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Foundry did not answer "${action}" within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, wait);
      this.pending.set(id, { resolve, reject, timer });
      send(target, { type: "request", id, action, params, timeoutMs });
    });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.owner?.close();
    this.table.stop();
    if (this.wss) {
      for (const ws of this.wss.clients) ws.terminate(); // lets peers notice and take over
      this.wss.close();
    }
  }
}
