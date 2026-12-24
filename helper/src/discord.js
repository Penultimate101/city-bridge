// The GM's own Discord bot. It reads the channels the GM page asks for, passes messages on, and posts
// roll prompts.
// Discord refuses bots that run inside a web page, so it lives in this helper.
//
// The bot token is a password. It comes from the extension settings and is never logged, sent to a
// web page or put in an error message. Message text is never logged either.

import { WebSocket } from "ws";

const API = "https://discord.com/api/v10";
const GATEWAY = "wss://gateway.discord.gg";
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // servers, server messages, message content
const PAGE = 100;
const MAX_PAGES = 10;
const MAX_RETRY_MS = 60_000;

// Close codes that mean trying again can't help.
const FATAL = {
  4004: "Discord doesn't accept the bot token. Copy it again from the Bot page of your application, and paste it in the City Bridge extension settings.",
  4014: "Turn on Message Content Intent on the Bot page of your application in the Discord Developer Portal, then reconnect.",
};

const log = (...args) => console.error("[city-bridge]", ...args);
export const isId = (v) => typeof v === "string" && /^\d{15,25}$/.test(v);

/** Discord's message, reduced to what the GM page uses, with ids in the text replaced by names. */
export function simplify(m) {
  const nameOf = (u) => u.member?.nick || u.global_name || u.username;
  const names = new Map((m.mentions ?? []).map((u) => [u.id, nameOf(u)]));
  const readable = (text) =>
    String(text ?? "")
      .replace(/<@!?(\d+)>/g, (all, id) => (names.has(id) ? `@${names.get(id)}` : all))
      .replace(/<a?(:\w+:)\d+>/g, "$1");
  const embeds = (m.embeds ?? []).map((e) =>
    [e.author?.name, e.title, e.description, ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).map(readable).join("\n"),
  );
  return {
    id: m.id,
    channel: m.channel_id,
    at: Date.parse(m.timestamp),
    who: m.member?.nick || m.author?.global_name || m.author?.username || "",
    user: m.webhook_id ? null : (m.author?.id ?? null),
    webhook: m.webhook_id ?? null,
    bot: !!m.author?.bot,
    text: [readable(m.content), ...embeds].filter(Boolean).join("\n"),
    mentions: [...(m.mentions ?? []), ...(m.interaction_metadata?.user ? [m.interaction_metadata.user] : [])].map((u) => ({ id: u.id, name: nameOf(u) })),
    files: (m.attachments ?? []).map((a) => a.filename),
  };
}

export class DiscordBot {
  #token;

  /** @param {{token:string, onEvent?:(event:object)=>void, onClick?:(interaction:object)=>Promise<void>, onState?:(state:object)=>void, api?:string, gateway?:string}} opts */
  constructor({ token, onEvent = () => {}, onClick = async () => {}, onState = () => {}, api = API, gateway = GATEWAY }) {
    this.#token = token;
    this.onEvent = onEvent;
    this.onClick = onClick;
    this.onState = onState;
    this.api = api;
    this.gateway = gateway;
    this.running = false;
    this.failures = 0;
    this.state = token ? { state: "off" } : { state: "no-token" };
  }

  start() {
    if (this.running || !this.#token) return;
    this.running = true;
    this.failures = 0;
    this.session = undefined;
    this.connect();
  }

  stop() {
    this.running = false;
    clearTimeout(this.retry);
    this.drop();
    if (this.#token) this.setState({ state: "off" });
  }

  setState(state) {
    this.state = state;
    this.onState(state);
  }

  drop() {
    clearTimeout(this.firstBeat);
    clearInterval(this.beat);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000);
  }

  connect() {
    this.setState({ state: "connecting" });
    const ws = new WebSocket(`${this.session?.url ?? this.gateway}/?v=10&encoding=json`);
    this.ws = ws;
    let answered = true;
    const send = (op, d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ op, d }));
    const beat = () => {
      if (!answered) return ws.terminate(); // the connection died quietly
      answered = false;
      send(1, this.session?.seq ?? null);
    };

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      const { op, d, s, t } = JSON.parse(raw.toString());
      if (s && this.session) this.session.seq = s;
      if (op === 10) {
        this.firstBeat = setTimeout(beat, d.heartbeat_interval * Math.random());
        this.beat = setInterval(beat, d.heartbeat_interval);
        if (this.session) send(6, { token: this.#token, session_id: this.session.id, seq: this.session.seq });
        else send(2, { token: this.#token, intents: INTENTS, properties: { os: process.platform, browser: "city-bridge", device: "city-bridge" } });
      } else if (op === 11) answered = true;
      else if (op === 1) send(1, this.session?.seq ?? null);
      else if (op === 7) ws.close(4900);
      else if (op === 9) {
        if (!d) this.session = undefined;
        ws.close(4900);
      } else if (op === 0) this.dispatch(t, d, s);
    });
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.drop();
      if (FATAL[code] || (code >= 4010 && code <= 4013)) {
        this.running = false;
        log(`Discord closed the bot's connection for good (${code})`);
        return this.setState({ state: "failed", why: FATAL[code] ?? `Discord refused the bot (code ${code}).` });
      }
      if (code === 4007 || code === 4009) this.session = undefined; // can't be resumed
      this.setState({ state: "connecting" });
      const wait = Math.min(1000 * 2 ** this.failures++, MAX_RETRY_MS);
      this.retry = setTimeout(() => this.running && this.connect(), wait * (0.5 + Math.random() / 2));
    });
    ws.on("error", () => {
      // close follows
    });
  }

  dispatch(type, d, seq) {
    if (type === "READY") this.session = { id: d.session_id, url: d.resume_gateway_url, seq };
    if (type === "READY" || type === "RESUMED") {
      this.failures = 0;
      if (type === "READY") this.me = { name: d.user.username, id: d.user.id, app: d.application?.id };
      return this.setState({ state: "on", name: this.me.name, app: this.me.app });
    }
    if (type === "INTERACTION_CREATE") {
      if (d.type === 3) this.onClick(d).catch((err) => log("a button press failed:", err.message));
      return;
    }
    if (d.author && d.author.id === this.me?.id) return; // the GM page already knows what the bot posts
    if (type === "MESSAGE_CREATE") this.onEvent({ type: "message", message: simplify(d) });
    // Discord also sends an update when a link preview loads; that one has no edit time.
    if (type === "MESSAGE_UPDATE" && d.edited_timestamp) this.onEvent({ type: "edit", message: simplify(d) });
    if (type === "MESSAGE_DELETE") this.onEvent({ type: "delete", channel: d.channel_id, ids: [d.id] });
    if (type === "MESSAGE_DELETE_BULK") this.onEvent({ type: "delete", channel: d.channel_id, ids: d.ids });
  }

  /** Messages posted in a channel after a given one, oldest first. Throws an Error written for the GM. */
  async messagesAfter(channel, after) {
    const found = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.get(`/channels/${channel}/messages?limit=${PAGE}&after=${after}`);
      batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      found.push(...batch.filter((m) => m.author?.id !== this.me?.id).map(simplify));
      if (batch.length < PAGE) break;
      after = batch.at(-1).id;
    }
    return found;
  }

  get(path) {
    return this.request("GET", path);
  }

  /** Post in a channel. Nothing the bot posts can ping anyone. */
  post(channel, message) {
    return this.request("POST", `/channels/${channel}/messages`, { ...message, allowed_mentions: { parse: [] } });
  }

  /** Change something the bot posted. */
  edit(channel, id, message) {
    return this.request("PATCH", `/channels/${channel}/messages/${id}`, { ...message, allowed_mentions: { parse: [] } });
  }

  remove(channel, id) {
    return this.request("DELETE", `/channels/${channel}/messages/${id}`);
  }

  /** Answer a button press. */
  answer(interaction, body) {
    return this.request("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, body);
  }

  /** Change what a button press was answered with, for up to 15 minutes. */
  editAnswer(interaction, message) {
    return this.request("PATCH", `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { ...message, allowed_mentions: { parse: [] } });
  }

  async request(method, path, body) {
    for (let tries = 0; ; tries++) {
      let res;
      try {
        res = await fetch(this.api + path, {
          method,
          headers: { Authorization: `Bot ${this.#token}`, "User-Agent": "DiscordBot (city-bridge, 1)", ...(body && { "Content-Type": "application/json" }) },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new Error("Discord didn't answer the bot.");
      }
      const data = await res.json().catch(() => null);
      if (res.ok) return data;
      if (res.status === 429 && tries < 5) {
        await new Promise((done) => setTimeout(done, Math.min(Number(data?.retry_after) || 1, 60) * 1000));
        continue;
      }
      if (res.status === 403 || res.status === 404) {
        throw new Error("The bot can't use this channel. Add it to the server, and give it View Channel, Send Messages and Read Message History there.");
      }
      throw new Error(`Discord refused the bot (error ${res.status}).`);
    }
  }
}
