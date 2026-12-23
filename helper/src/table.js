// Links the GM page (the ICON Companion's GM screen) with the GM's Discord bot. The page says which
// channels it wants, gets their messages, and can post roll prompts there. It can also keep itself in
// the sync folder. It can't reach Foundry or the token.

import { DiscordBot, isId } from "./discord.js";
import { RollPrompts } from "./rolls.js";
import { readSync, writeSync } from "./sync.js";

const LINGER_MS = 30_000; // the bot stays on through a page reload
const MAX_CHANNELS = 50;

export class Table {
  /** @param {{send:(client:object, msg:object)=>void, onChange?:()=>void, discordToken?:string, syncFolder?:string, api?:string, gateway?:string}} opts */
  constructor({ send, onChange = () => {}, discordToken = "", syncFolder = "", ...options }) {
    this.send = send;
    this.syncFolder = syncFolder;
    this.clients = new Map(); // connection -> Set of channel ids
    this.bot = new DiscordBot({
      token: discordToken,
      ...options,
      onEvent: (event) => this.pass(event),
      onClick: (interaction) => this.rolls.click(interaction),
      onState: (state) => {
        for (const client of this.clients.keys()) send(client, { type: "discord", ...state });
        onChange();
      },
    });
    this.rolls = new RollPrompts({
      bot: this.bot,
      // The page may have reloaded since it asked, so tell whichever pages are open now.
      onRoll: (roll) => {
        for (const client of this.clients.keys()) send(client, { type: "rolled", ...roll });
      },
    });
    this.onChange = onChange;
  }

  get state() {
    return { pages: this.clients.size, discord: this.bot.state };
  }

  join(client) {
    clearTimeout(this.leaving);
    this.clients.set(client, new Set());
    this.send(client, { type: "table-welcome", discord: this.bot.state, sync: !!this.syncFolder });
    this.bot.start();
    this.onChange();
  }

  leave(client) {
    if (!this.clients.delete(client)) return;
    if (!this.clients.size) this.leaving = setTimeout(() => this.bot.stop(), LINGER_MS);
    this.onChange();
  }

  stop() {
    clearTimeout(this.leaving);
    this.clients.clear();
    this.bot.stop();
  }

  pass(event) {
    const channel = event.channel ?? event.message.channel;
    for (const [client, channels] of this.clients) if (channels.has(channel)) this.send(client, event);
  }

  async receive(client, msg) {
    if (msg.type === "ask" || msg.type === "remove") {
      const answer = { type: "done", ref: msg.ref };
      try {
        if (!this.clients.get(client).has(msg.channel)) throw new Error("Connect this channel on the GM screen first.");
        if (msg.type === "ask") answer.id = await this.rolls.ask(msg);
        else await this.rolls.remove(msg.channel, msg.id);
      } catch (err) {
        answer.why = err.message;
      }
      return this.send(client, answer);
    }
    if (msg.type === "sync-read" || msg.type === "sync-write") {
      const answer = { type: "done", ref: msg.ref };
      try {
        if (!this.syncFolder) throw new Error("No sync folder is set in the City Bridge extension settings.");
        Object.assign(answer, msg.type === "sync-read" ? readSync(this.syncFolder) : writeSync(this.syncFolder, msg));
      } catch (err) {
        answer.why = err.message;
      }
      return this.send(client, answer);
    }
    if (msg.type !== "watch" || !Array.isArray(msg.channels)) return;
    const wanted = msg.channels.filter((c) => isId(c?.id)).slice(0, MAX_CHANNELS);
    this.clients.set(client, new Set(wanted.map((c) => c.id)));
    // What was said while the page was closed or the connection was down.
    for (const { id, after } of wanted) {
      if (!isId(after) || this.bot.state.state === "no-token") continue;
      try {
        for (const message of await this.bot.messagesAfter(id, after)) this.send(client, { type: "message", message });
      } catch (err) {
        this.send(client, { type: "channel-problem", channel: id, why: err.message });
      }
    }
  }
}
