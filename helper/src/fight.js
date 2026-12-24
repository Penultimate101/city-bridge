// A fight that runs in Foundry, played from Discord. While one is on, the bot posts whose turn it is
// and the rolls made in Foundry, with buttons to attack and save. A player picks from their own
// character's list, only they see the picking, and the module rolls it in the GM's Foundry.

import { randomUUID } from "node:crypto";
import { EPHEMERAL, REPLY, UPDATE, button, clean, plain, rows } from "./discord-parts.js";
import { isId } from "./discord.js";

const LATER = 6; // "seen", without changing anything
const GM_CHOICE_MS = 4000; // a roll that takes longer is waiting for the GM
const ROLL_MS = 14 * 60_000; // Discord lets the bot change its answer for 15 minutes
const MAX_KEPT = 300;
const MAX_OPTIONS = 25;
const MODS = [3, 2, 1, 0, -1, -2, -3];
const OUTCOMES = { crit: "critical hit", hit: "hit", miss: "miss", auto: "auto-hit" };
const DAMAGE = { crit: "critical hit", hit: "hit", miss: "miss", area: "area", "save-fail": "failed save", "save-success": "successful save" };

const modLabel = (n) => (n === 0 ? "No extra boons or curses" : `${Math.abs(n)} ${n > 0 ? "boon" : "curse"}${Math.abs(n) > 1 ? "s" : ""}`);
const tidy = (text) => plain(clean(String(text).replace(/\s*[—–]\s*/g, ", ").replace(/^, /, ""), 200));

/** One roll from Foundry in words, without who rolled it. */
export function describe(roll) {
  const at = roll.targets?.length ? ` against ${roll.targets.map(tidy).join(", ")}` : "";
  const start = `${tidy(roll.title) || "roll"}${at}: `;
  if (roll.kind === "attack") {
    const words = [roll.evaded ? "evaded" : OUTCOMES[roll.outcome], roll.exceed && "exceed"].filter(Boolean).join(", ");
    return start + [roll.total, words && `**${words}**`].filter((v) => v != null && v !== "").join(", ");
  }
  if (roll.kind === "damage") {
    const times = roll.times > 1 ? `, ${roll.times} times` : "";
    return `${start}**${roll.total} damage**${times}${DAMAGE[roll.outcome] ? ` (${DAMAGE[roll.outcome]})` : ""}`;
  }
  return `${start}${tidy(roll.total)}${roll.result ? `, **${tidy(roll.result)}**` : ""}`;
}

function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_KEPT) map.delete(map.keys().next().value);
}

const menu = (id, placeholder, options, picked) => ({
  type: 1,
  components: [{ type: 3, custom_id: id, placeholder, options: options.slice(0, MAX_OPTIONS).map((o) => ({ label: clean(o.name, 100) || "?", value: String(o.id), ...(o.note && { description: clean(o.note, 100) }), default: String(o.id) === String(picked) })) }],
});

export class Fight {
  /** @param {{bot:object, foundry:(action:string, params?:object, timeoutMs?:number)=>Promise<any>, onChange?:()=>void, onPost?:(message:object, who:string, text:string)=>void}} opts */
  constructor({ bot, foundry, onChange = () => {}, onPost = () => {} }) {
    this.bot = bot;
    this.foundry = foundry;
    this.onChange = onChange;
    this.onPost = onPost;
    this.channel = null;
    this.foes = true;
    this.players = new Map(); // Discord user -> the character they last played
    this.last = new Map(); // character -> what they last picked, to start from
    this.drafts = new Map(); // what a player is picking
    this.damage = new Map(); // attacks whose damage can still be rolled
  }

  get state() {
    return { on: !!this.channel, channel: this.channel, foes: this.foes };
  }

  /** Start a fight in a channel. Throws an Error written for the GM. */
  async start({ channel, foes = true }) {
    if (!isId(channel)) throw new Error("That channel can't be used.");
    await this.foundry("fight.start", { foes: !!foes }).catch((err) => {
      throw new Error(/^Unknown action/.test(err.message) ? "Update the City Bridge module in Foundry to the newest version first." : err.message);
    });
    try {
      if (channel !== this.channel) await this.bot.post(channel, { content: "⚔️ **A fight begins.** Roll with these buttons. Only you see what you pick.", components: this.buttons() });
    } catch (err) {
      if (!this.channel) this.foundry("fight.stop").catch(() => {});
      throw err;
    }
    this.channel = channel;
    this.foes = !!foes;
    this.onChange();
  }

  async stop() {
    this.channel = null;
    this.drafts.clear();
    this.damage.clear();
    this.onChange();
    await this.foundry("fight.stop").catch(() => {}); // Foundry may be closed already
  }

  /** Foundry reloaded in the middle of a fight. */
  async resume() {
    // Its map may still be loading.
    for (let tries = 0; this.channel && tries < 10; tries++) {
      try {
        return await this.foundry("fight.start", { foes: this.foes });
      } catch {
        await new Promise((done) => setTimeout(done, 3000).unref());
      }
    }
  }

  buttons(who = "") {
    return rows([button("Attack", `fight:open:attack:${who}`, 1), button("Save", `fight:open:save:${who}`)]);
  }

  /** News from Foundry: a turn began, or someone rolled. */
  async hear(news) {
    if (!this.channel) return;
    if (news.event === "turn") return this.bot.post(this.channel, { content: `▶️ **${tidy(news.name)}**, it's your turn.`, components: this.buttons(news.who) });
    if (news.event !== "roll") return;
    let components = [];
    if (news.damage) {
      const id = randomUUID().slice(0, 8);
      remember(this.damage, id, { ...news.damage, name: news.name });
      components = rows([button("Roll damage", `fight:damage:${id}`, 1)]);
    }
    const words = describe(news);
    const posted = await this.bot.post(this.channel, { content: `${news.kind === "damage" ? "💥" : "🎲"} **${tidy(news.name)}**, ${words}`, components });
    this.onPost(posted, news.name, words.replace(/\*\*/g, "").replace(/\\(.)/g, "$1"));
  }

  async click(i) {
    const [, step, a, b] = String(i.data?.custom_id ?? "").split(":");
    const fresh = step === "open" || step === "damage"; // pressed on a post everyone sees
    const say = (type, content, components = []) => this.bot.answer(i, { type, data: { content, components, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
    const tell = (content, components) => say(fresh ? REPLY : UPDATE, content, components);
    if (!this.channel) return tell("This fight is over.");
    const user = i.member?.user?.id;
    try {
      if (step === "open") return await this.open({ kind: a, who: b || this.players.get(user), user, tell });
      if (step === "who") return await this.open({ kind: a, who: b, user, tell });
      if (step === "damage") return await this.rollDamage(i, a, say);

      const draft = this.drafts.get(a);
      if (!draft || draft.user !== user) return tell("This roll is closed. Press the button again.");
      if (step === "other") return await this.open({ kind: draft.kind, user, tell });
      if (step === "set") {
        draft.picked[b] = i.data.values?.[0];
        return await this.bot.answer(i, { type: LATER });
      }
      if (step === "go") return await this.go(i, a, draft, tell);
    } catch (err) {
      await tell(this.explain(err));
    }
  }

  // Errors from the module are written for players. The helper's own talk about pairing and tabs.
  explain(err) {
    return /^Foundry /.test(err.message) || /Claude window/.test(err.message) ? "Foundry isn't answering. Tell your GM." : err.message;
  }

  async open({ kind, who, user, tell }) {
    const characters = await this.foundry("fight.characters", {}, 2500);
    if (!characters.length) return tell("There's no player character on the map the GM has open.");
    if (!characters.some((c) => c.id === who)) {
      if (characters.length > 1) return tell("Who are you playing?", rows(characters.slice(0, 25).map((c) => button(clean(c.name, 80), `fight:who:${kind}:${c.id}`))));
      who = characters[0].id;
    }
    this.players.set(user, who);
    const form = await this.foundry("fight.form", { who, kind }, 2500);
    if (kind === "save" && !form.saves.length) return tell(`${plain(form.name)} has no status to save against.`);
    const keep = (list, id) => (list?.some((o) => o.id === id) ? id : list?.length === 1 ? list[0].id : undefined);
    const last = this.last.get(who) ?? {};
    const picked = kind === "save" ? { status: keep(form.saves), mod: "0" } : { attack: keep(form.attacks, last.attack), target: keep(form.targets, last.target), mod: "0" };
    const id = randomUUID().slice(0, 8);
    remember(this.drafts, id, { kind, who, user, form, picked, several: characters.length > 1 });
    if (kind !== "save" && !form.targets.length) return tell("There's nobody to attack on the map.");
    return tell(...this.show(id));
  }

  show(id, note = "") {
    const { kind, form, picked, several } = this.drafts.get(id);
    const mods = menu(`fight:set:${id}:mod`, "Boons or curses", MODS.map((n) => ({ id: n, name: modLabel(n) })), picked.mod);
    const menus =
      kind === "save"
        ? [
            menu(`fight:set:${id}:status`, "Save against", form.saves, picked.status),
            mods,
            ...(form.blessed ? [menu(`fight:set:${id}:blessing`, "Blessed", [{ id: "no", name: "Keep your Blessed charge" }, { id: "yes", name: "Spend a Blessed charge", note: "+1 boon" }], picked.blessing ?? "no")] : []),
          ]
        : [menu(`fight:set:${id}:attack`, "Attack with", form.attacks, picked.attack), menu(`fight:set:${id}:target`, "Target", form.targets, picked.target), mods];
    const text = `**${plain(clean(form.name, 80))}** ${kind === "save" ? "saves" : "attacks"}. Statuses${kind === "save" ? "" : ", height and the ability's own boons"} are counted already, so add only what's extra.`;
    return [note ? `${note}\n${text}` : text, [...menus, ...rows([button("Roll", `fight:go:${id}`, 1), ...(several ? [button("Another character", `fight:other:${id}`)] : [])])]];
  }

  async go(i, id, draft, tell) {
    const { kind, who, picked } = draft;
    if (kind === "save" ? !picked.status : !picked.attack || !picked.target) {
      return tell(...this.show(id, kind === "save" ? "⚠️ Pick a status first." : "⚠️ Pick an attack and a target first."));
    }
    this.drafts.delete(id);
    const mod = Number(picked.mod) || 0;
    const extra = { boons: Math.max(0, mod), curses: Math.max(0, -mod) };
    if (kind === "attack") this.last.set(who, { attack: picked.attack, target: picked.target });
    await tell("Rolling in Foundry.");
    const params = kind === "save" ? { who, status: picked.status, blessing: picked.blessing === "yes", ...extra } : { who, attack: picked.attack, target: picked.target, ...extra };
    await this.finish(i, `fight.${kind}`, params);
  }

  async rollDamage(i, id, say) {
    const attack = this.damage.get(id);
    if (!attack) return say(REPLY, "That damage was rolled already, or the fight moved on.");
    this.damage.delete(id); // a second press must not roll twice
    const { name, ...params } = attack;
    await say(REPLY, `Rolling ${plain(name)}'s damage in Foundry.`);
    const done = await this.finish(i, "fight.damage", params);
    if (done) await this.bot.edit(i.channel_id, i.message.id, { components: [] }).catch(() => {});
    else this.damage.set(id, attack);
  }

  // Have Foundry roll, and keep the player's own message up to date. The roll itself is posted when
  // Foundry reports it. Says whether a roll was made.
  async finish(i, action, params) {
    const update = (content) => this.bot.editAnswer(i, { content, components: [] }).catch(() => {});
    let settled = false;
    const slow = setTimeout(() => !settled && update("Your GM has a choice to make in Foundry first, such as placing the area."), GM_CHOICE_MS);
    let said;
    let rolled = false;
    try {
      rolled = !!(await this.foundry(action, params, ROLL_MS)).rolled;
      said = rolled ? "Rolled." : "Nothing was rolled. Ask your GM.";
    } catch (err) {
      said = this.explain(err);
    }
    settled = true;
    clearTimeout(slow);
    await update(said);
    return rolled;
  }
}
