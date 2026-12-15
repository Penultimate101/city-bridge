// The connection between this helper and the City Bridge module in the GM's browser.
// The browser dials in (a web page can't accept connections), proves itself with the pairing code,
// and then answers requests. Structure follows joemasar/foundry-mcp (MIT, see THIRD_PARTY_NOTICES.md),
// with an added check on which web page is connecting.

import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { isAllowedOrigin, tokensMatch } from "./config.js";

const log = (...args) => console.error("[city-bridge]", ...args);

export class FoundryBridge {
  /** @param {{host:string, port:number, token:string, forgeAddress?:string}} opts */
  constructor({ host, port, token, forgeAddress }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.forgeAddress = forgeAddress;
    this.client = undefined;
    this.info = undefined;
    this.pending = new Map();
    this.listenError = undefined;
    this.lastRejection = undefined;
  }

  start() {
    this.wss = new WebSocketServer({
      host: this.host,
      port: this.port,
      maxPayload: 150 * 1024 * 1024,
      verifyClient: ({ origin }, done) => {
        if (isAllowedOrigin(origin, this.forgeAddress)) return done(true);
        this.lastRejection = `a page at ${origin || "(no origin)"} tried to connect and was refused`;
        log(this.lastRejection);
        done(false, 403, "Origin not allowed");
      },
    });
    this.wss.on("listening", () => log(`waiting for Foundry on ws://${this.host}:${this.port}`));
    this.wss.on("error", (err) => {
      this.listenError =
        err.code === "EADDRINUSE"
          ? `Port ${this.port} is already in use. Another copy of the City Bridge helper is probably running (for example in the Claude desktop app and in Claude Code at the same time). Close one of them.`
          : `Could not open the helper's port: ${err.message}`;
      log(this.listenError);
    });
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req));
    this.heartbeat = setInterval(() => {
      if (this.client?.readyState === WebSocket.OPEN) this.client.ping();
    }, 20_000);
  }

  onConnection(ws, req) {
    let authed = false;
    const origin = req.headers.origin;
    const helloTimer = setTimeout(() => {
      if (!authed) ws.close(4001, "No hello received");
    }, 10_000);

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!authed) {
        if (msg.type !== "hello" || !tokensMatch(msg.token, this.token)) {
          this.lastRejection = `a Foundry page at ${origin} used the wrong pairing code`;
          log(this.lastRejection);
          ws.send(JSON.stringify({ type: "rejected", reason: "Wrong pairing code" }));
          ws.close(4003, "Wrong pairing code");
          return;
        }
        authed = true;
        clearTimeout(helloTimer);
        if (this.client && this.client !== ws) this.client.close(4000, "Replaced by a newer connection");
        this.client = ws;
        this.info = {
          world: msg.world,
          worldId: msg.worldId,
          system: `${msg.system} ${msg.systemVersion}`,
          foundry: msg.foundryVersion,
          module: msg.moduleVersion,
          user: msg.user,
          address: origin,
          connectedAt: new Date().toISOString(),
        };
        ws.send(JSON.stringify({ type: "welcome" }));
        log(`Foundry connected: "${msg.world}" at ${origin}`);
        return;
      }

      if (msg.type === "response" && typeof msg.id === "string") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? "Unknown error in Foundry"));
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (this.client === ws) {
        this.client = undefined;
        this.info = undefined;
        log("Foundry disconnected");
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("Foundry disconnected before answering"));
          this.pending.delete(id);
        }
      }
    });
    ws.on("error", (err) => log("socket error:", err.message));
  }

  get connected() {
    return this.client?.readyState === WebSocket.OPEN;
  }

  request(action, params = {}, timeoutMs = 60_000) {
    if (this.listenError) return Promise.reject(new Error(this.listenError));
    if (!this.connected) {
      return Promise.reject(
        new Error(
          "Foundry is not connected. Open the world in Chrome or Edge, log in as the GM, and check that City Bridge is enabled with 'Connect to Claude' ticked and the right pairing code. Use foundry_status for details.",
        ),
      );
    }
    const id = randomUUID();
    const client = this.client;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Foundry did not answer "${action}" within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      client.send(JSON.stringify({ type: "request", id, action, params }));
    });
  }

  stop() {
    clearInterval(this.heartbeat);
    this.wss?.close();
  }
}
