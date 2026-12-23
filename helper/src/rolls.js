// The Roll button. The GM page asks for a roll, the bot posts it with a button, and a player presses
// it, says who they roll for (when several were asked) and how many dice, and the bot rolls.

import { randomInt } from "node:crypto";
import { isId } from "./discord.js";

const MAX_DICE = 9;
const MAX_PROMPTS = 200;
const EPHEMERAL = 64;
const REPLY = 4; // a new message
const UPDATE = 7; // change the message that was clicked
const OUTCOMES = ["fail", "partial", "success", "critical"];

/** ICON's d6 pools: keep the highest, two sixes are critical, and 0 dice is 2d6 keeping the lowest. */
export function rollPool(pool, die = () => randomInt(1, 7)) {
  const dice = Array.from({ length: pool || 2 }, die);
  const kept = pool ? Math.max(...dice) : Math.min(...dice);
  const outcome = pool && dice.filter((d) => d === 6).length > 1 ? "critical" : kept === 6 ? "success" : kept >= 4 ? "partial" : "fail";
  return { dice, outcome };
}

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const plain = (v) => v.replace(/[\\*_~`|>#[\]]/g, "\\$&");
const button = (label, id, style = 2) => ({ type: 2, style, label, custom_id: id });
const rows = (buttons) => Array.from({ length: Math.ceil(buttons.length / 5) }, (_, i) => ({ type: 1, components: buttons.slice(i * 5, i * 5 + 5) }));

export class RollPrompts {
  /** @param {{bot:object, onRoll:(roll:object)=>void}} opts */
  constructor({ bot, onRoll }) {
    this.bot = bot;
    this.onRoll = onRoll;
    this.prompts = new Map(); // Discord message id -> what was asked
  }

  /** Post a prompt with its button. Returns the message id. */
  async ask({ channel, content, action, people, outcomes }) {
    if (!isId(channel)) throw new Error("That channel can't be used.");
    const names = (Array.isArray(people) ? people : []).map((n) => clean(n, 80)).filter(Boolean).slice(0, 25);
    const sent = await this.bot.post(channel, { content: String(content ?? "").slice(0, 2000), components: rows([button("Roll", "roll", 1)]) });
    const labels = Object.fromEntries(OUTCOMES.map((o) => [o, clean(outcomes?.[o], 60) || o]));
    this.prompts.set(sent.id, { channel, action: clean(action, 60), people: names, labels, rolled: new Set() });
    if (this.prompts.size > MAX_PROMPTS) this.prompts.delete(this.prompts.keys().next().value);
    return sent.id;
  }

  /** Take back a prompt this helper posted. */
  async remove(channel, id) {
    if (this.prompts.get(id)?.channel !== channel) throw new Error("Only prompts the bot posted since it started can be taken back.");
    await this.bot.remove(channel, id);
    this.prompts.delete(id);
  }

  async click(i) {
    const [step, prompt = i.message?.id, who = "", count = ""] = String(i.data?.custom_id ?? "").split(":");
    const say = (type, content, components = []) => this.bot.answer(i, { type, data: { content, components, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
    const asked = this.prompts.get(prompt);
    if (!asked) return say(step === "roll" ? REPLY : UPDATE, "This prompt is closed. Roll the way you usually do.");

    const player = i.member?.nick || i.member?.user?.global_name || i.member?.user?.username || "Someone";
    // Several people were asked: which of them is this?
    if (step === "roll" && asked.people.length > 1) {
      return say(REPLY, "Who are you rolling for?", rows(asked.people.map((name, n) => button(name, `who:${prompt}:${n}`))));
    }
    const index = Number(who || 0);
    const name = asked.people[index] ?? player;
    if (asked.rolled.has(name)) return say(step === "roll" ? REPLY : UPDATE, `${plain(name)} already rolled.`);
    if (step === "roll" || step === "who") {
      const dice = Array.from({ length: MAX_DICE + 1 }, (_, n) => button(String(n), `dice:${prompt}:${index}:${n}`));
      return say(step === "roll" ? REPLY : UPDATE, "How many dice, with everything counted?", rows(dice));
    }
    const pool = Number(count);
    if (step !== "dice" || !count || !Number.isInteger(pool) || pool < 0 || pool > MAX_DICE) return;

    asked.rolled.add(name);
    const { dice, outcome } = rollPool(pool);
    // Tell Discord first: it waits only 3 seconds for an answer.
    await say(UPDATE, "Rolled.").catch(() => {});
    this.onRoll({ prompt, channel: asked.channel, name, user: i.member?.user?.id ?? null, dice, pool, outcome });
    const what = asked.action ? ` rolled **${plain(asked.action)}**` : " rolled";
    await this.bot.post(asked.channel, {
      content: `🎲 **${plain(name)}**${what}: ${dice.join(", ")}${pool ? "" : " (lowest)"}. **${asked.labels[outcome]}**`,
      message_reference: { message_id: prompt, fail_if_not_exists: false },
    });
  }
}
