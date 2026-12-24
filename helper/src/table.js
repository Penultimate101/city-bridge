// Links the GM page (the ICON Companion's GM screen) with the GM's Discord bot. The page says which
// channels it wants, gets their messages, and can post roll prompts there. It can also keep itself in
// the sync folder, and start or end a fight played from Discord. That is all it can do in Foundry, and
// it never sees the token.

import { DiscordBot, isId, simplify } from "./discord.js";
import { Fight } from "./fight.js";
import { RollPrompts } from "./rolls.js";
import { readSync, writeSync } from "./sync.js";

const LINGER_MS = 30_000; // the bot stays on through a page reload
const MAX_CHANNELS = 50;

export class Table {
  /** @param {{send:(client:object, msg:object)=>void, onChange?:()=>void, foundry?:(action:string, params?:object, timeoutMs?:number)=>Promise<any>, discordToken?:string, syncFolder?:string, api?:string, gateway?:string}} opts */
  constructor({ send, onChange = () => {}, foundry = async () => {}, discordToken = "", syncFolder = "", ...options }) {
    this.send = send;
    this.syncFolder = syncFolder;
    this.clients = new Map(); // connection -> Set of channel ids
    this.bot = new DiscordBot({
      token: discordToken,
      ...options,
      onEvent: (event) => this.pass(event),
      onClick: (interaction) => (String(interaction.data?.custom_id).startsWith("fight:") ? this.fight : this.rolls).click(interaction),
      onState: (state) => {
        this.tellPages({ type: "discord", ...state });
        onChange();
      },
    });
    this.rolls = new RollPrompts({
      bot: this.bot,
      // The page may have reloaded since it asked, so tell whichever pages are open now.
      onRoll: (roll) => this.tellPages({ type: "rolled", ...roll }),
    });
    this.foundryOn = false;
    this.fight = new Fight({
      bot: this.bot,
      foundry,
      onChange: () => this.tellPages(this.fightNews),
      // The page keeps the fight in its session log, under the character's name.
      onPost: (message, who, text) => this.pass({ type: "message", message: { ...simplify(message), who, text } }),
    });
    this.onChange = onChange;
  }

  get state() {
    return { pages: this.clients.size, discord: this.bot.state };
  }

  get fightNews() {
    return { type: "fight", ...this.fight.state, foundry: this.foundryOn };
  }

  tellPages(msg) {
    for (const client of this.clients.keys()) this.send(client, msg);
  }

  /** Foundry connected or went away. */
  foundryChanged(on) {
    this.foundryOn = on;
    this.tellPages(this.fightNews);
    if (on) this.fight.resume();
  }

  join(client) {
    clearTimeout(this.leaving);
    this.clients.set(client, new Set());
    this.send(client, { type: "table-welcome", discord: this.bot.state, sync: !!this.syncFolder, fight: this.fightNews });
    this.bot.start();
    this.onChange();
  }

  leave(client) {
    if (!this.clients.delete(client)) return;
    this.rest();
    this.onChange();
  }

  // Nobody needs the bot once the page is closed, unless a fight is on.
  rest() {
    clearTimeout(this.leaving);
    if (!this.clients.size && !this.fight.state.on) this.leaving = setTimeout(() => this.bot.stop(), LINGER_MS);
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
    if (msg.type === "fight-start" || msg.type === "fight-stop") {
      const answer = { type: "done", ref: msg.ref };
      try {
        if (msg.type === "fight-stop") await this.fight.stop();
        else {
          if (!this.clients.get(client).has(msg.channel)) throw new Error("Connect this channel on the GM screen first.");
          await this.fight.start(msg);
        }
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
