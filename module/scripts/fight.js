// Lets players roll their fights from Discord. The helper's bot asks for a character's attacks,
// targets and saves, and hands back what the player picked. The roll itself is made here by the ICON
// system's own character sheet, so statuses, height, evasion and relics count exactly as they do when
// someone rolls in Foundry.
//
// What leaves Foundry goes to a channel players read. So hidden tokens and rolls that aren't public
// never do, and neither does a foe's defense, armor or HP.

import { gapBetween } from "./scene-utils.js";

const BASIC = { light: { name: "Light Attack", note: "1 action" }, heavy: { name: "Heavy Attack", note: "2 actions" } };
const CHARACTERS = ["icon", "foe", "legend", "summon"];
const FOES = ["foe", "legend"];

let fight = null; // {foes: also send foes' rolls}
let emit = () => {};
let job = null; // the roll being made for a player right now
let queue = Promise.resolve();

// A problem in words a player can read.
class Told extends Error {}

// ---------- who and what ----------

const tokens = () => canvas.scene?.tokens.contents.filter((t) => !t.hidden && CHARACTERS.includes(t.actor?.type)) ?? [];
const playerTokens = () => tokens().filter((t) => t.actor.type === "icon");

function tokenOf(who) {
  const token = playerTokens().find((t) => t.actor.id === who);
  if (!token) throw new Told("That character isn't on the map the GM has open.");
  return token;
}

const plainText = (html) => new DOMParser().parseFromString(html ?? "", "text/html").body.textContent.replace(/\s+/g, " ").trim();
const deals = (part) => !!(part?.mult > 0 || part?.flat > 0 || part?.fray);

function away(from, to) {
  if (canvas.scene.grid.type !== CONST.GRID_TYPES.SQUARE) return "";
  const spaces = gapBetween(from, to, canvas.scene.grid.size);
  return `${spaces} ${spaces === 1 ? "space" : "spaces"} away`;
}

async function attacksOf(actor) {
  const sheet = actor.sheet;
  const equipped = new Set(actor.system.combat?.equippedAbilities?.filter(Boolean) ?? []);
  const abilities = actor.items.filter((i) => i.type === "ability" && (!equipped.size || equipped.has(i.id)));
  const found = [];
  for (const item of abilities) {
    const detail = await sheet._getAbilityDetail(item.id);
    if (!detail?.isAttack) continue;
    const range = detail.tags?.find((t) => /^range/i.test(t.label ?? ""))?.label;
    found.push({ id: item.id, name: item.name, note: [detail.cost, range, detail.comboArmed && "combo"].filter(Boolean).join(", ") });
  }
  return [...found, ...Object.entries(BASIC).map(([id, a]) => ({ id, ...a }))];
}

function targetsOf(token) {
  const side = (t) => (FOES.includes(t.actor.type) ? 0 : 1);
  return tokens()
    .filter((t) => t.id !== token.id && !t.combatant?.isDefeated)
    .sort((a, b) => side(a) - side(b) || a.name.localeCompare(b.name))
    .map((t) => ({ id: t.id, name: t.name, note: away(token, t) }));
}

async function form({ who, kind }) {
  const token = tokenOf(who);
  if (kind === "save") {
    const blessed = token.actor.effects.some((e) => e.statuses?.has("blessed"));
    return { name: token.name, blessed, saves: token.actor.sheet._saveableStatuses().map((s) => ({ id: s.uuid, name: s.name })) };
  }
  return { name: token.name, attacks: await attacksOf(token.actor), targets: targetsOf(token) };
}

// ---------- rolling with the character's own sheet ----------

// Press one of the sheet's buttons without opening the sheet.
function press(actor, action, dataset = {}) {
  const sheet = actor.sheet;
  const entry = sheet.options.actions?.[action];
  const handler = typeof entry === "function" ? entry : entry?.handler;
  if (!handler) throw new Told("This version of the ICON system can't roll from Discord. Roll in Foundry.");
  return handler.call(sheet, new Event("click"), { dataset });
}

const raise = (input, by) => by && (input.value = Number(input.value || 0) + by);
const changed = (input) => ["input", "change"].forEach((type) => input.dispatchEvent(new Event(type, { bubbles: true })));

// Fill in one of the system's roll windows with what the player picked. Returns false when the
// window needs the GM.
const WINDOWS = {
  ".icon-roll-dialog--attack": (root, form) => {
    if (!root.querySelector(`.icon-roll-target[data-token-id="${CSS.escape(job.target)}"]`)) return false; // outside the placed area
    const pick = root.querySelector(`input[name="attackTarget"][value="${CSS.escape(job.target)}"]`);
    if (pick && !pick.checked) {
      pick.checked = true;
      changed(pick);
    }
    for (const name of ["boons", "curses"]) {
      raise(form.elements[name], job[name]);
      changed(form.elements[name]);
    }
  },
  ".icon-roll-dialog--damage": (root, form) => {
    if (!job.outcome) return;
    const option = (value) => form.querySelector(`input[name="outcome"][value="${value}"]`);
    const outcome = option(job.outcome) ?? (job.outcome === "crit" ? option("hit") : null); // a crit adds nothing to fixed damage
    if (!outcome) return false;
    outcome.checked = true;
    changed(outcome);
  },
  ".icon-save-dialog": (root, form) => {
    const status = form.querySelector('[name="effectUuid"]');
    if (status?.value !== job.status) return false;
    raise(form.querySelector('[name="boons"]'), job.boons);
    raise(form.querySelector('[name="curses"]'), job.curses);
    const blessing = form.querySelector('[name="useBlessing"]');
    if (blessing) blessing.checked = !!job.blessing;
  },
};

async function answerWindow(app, html) {
  const mine = job;
  if (!mine) return;
  const kind = Object.keys(WINDOWS).find((selector) => html.querySelector(selector));
  if (!kind) return;
  // The system sets up its window after this hook, and Foundry can't close one that is still opening.
  for (let i = 0; i < 100 && !app.rendered; i++) await new Promise((done) => setTimeout(done, 20));
  await new Promise((done) => setTimeout(done, 0));
  if (job !== mine) return;
  const root = html.querySelector(kind);
  const form = root.closest("form") ?? html.querySelector("form");
  if (WINDOWS[kind](root, form) === false) return;
  html.querySelector('button[data-action="ok"]')?.click();
}

function setTargets(ids) {
  for (const token of Array.from(game.user.targets)) if (!ids.includes(token.id)) token.setTarget(false, { releaseOthers: false });
  for (const id of ids) canvas.tokens.get(id)?.setTarget(true, { releaseOthers: false });
}

// One roll at a time: they share the GM's targets.
function inTurn(work) {
  const run = queue.then(work);
  queue = run.catch(() => {});
  return run;
}

/** Make a roll for a player. Resolves once it's done, or once the GM has called it off. */
function roll(details, targets, start) {
  return inTurn(async () => {
    const token = tokenOf(details.who);
    if (targets.some((id) => !tokens().some((t) => t.id === id))) throw new Told("That target isn't on the map any more. Pick again.");
    const before = Array.from(game.user.targets, (t) => t.id);
    job = { ...details, actor: token.actor, rolled: false };
    const hook = Hooks.on("renderDialogV2", (app, html) => {
      answerWindow(app, html).catch((err) => console.error("city-bridge | couldn't fill in a roll window", err));
    });
    try {
      if (targets.length) setTargets(targets);
      await start(token.actor);
      return { rolled: job.rolled };
    } catch (err) {
      if (err instanceof Told) throw err;
      console.error("city-bridge | the ICON system couldn't make a roll", err);
      throw new Told("Something went wrong with that roll in Foundry. Your GM can make it there.");
    } finally {
      Hooks.off("renderDialogV2", hook);
      job = null;
      setTargets(before);
    }
  });
}

const count = (v) => Math.min(9, Math.max(0, Math.floor(Number(v) || 0)));

const attack = ({ who, attack: id, target, boons, curses }) =>
  roll({ kind: "attack", who, attack: id, target: String(target), boons: count(boons), curses: count(curses) }, [String(target)], async (actor) => {
    if (BASIC[id]) {
      job.parts = { hit: { fray: true }, miss: { fray: true } };
      return press(actor, "basicAttackRoll", { heavy: String(id === "heavy") });
    }
    if (!actor.items.get(id)) throw new Told("That character doesn't have this ability any more.");
    const detail = await actor.sheet._getAbilityDetail(id);
    job.parts = detail.comboArmed && detail.parsedCombo ? detail.parsedCombo : detail.parsed;
    return press(actor, "abilityAttackRoll", { itemId: id });
  });

const damage = ({ who, attack: id, targets, outcome }) =>
  roll({ kind: "damage", who, attack: id, outcome }, targets.map(String), (actor) =>
    BASIC[id] ? press(actor, "basicDamageRoll", { heavy: String(id === "heavy") }) : press(actor, "abilityDamageRoll", { itemId: id }),
  );

const save = ({ who, status, boons, curses, blessing }) =>
  roll({ kind: "save", who, status, boons: count(boons), curses: count(curses), blessing }, [], (actor) => {
    if (!actor.sheet._saveableStatuses().some((s) => s.uuid === status)) throw new Told("That status is already gone.");
    return press(actor, "rollSave", { effectUuid: status });
  });

// ---------- telling Discord ----------

const isPublic = (message) => !message.blind && !message.whisper?.length;

/** A target's name as the players see it, or null for one they can't see. */
function shownName(scene, uuid, tokenId) {
  const actor = fromUuidSync(uuid);
  const found = tokenId ? [scene?.tokens.get(tokenId)].filter(Boolean) : actor?.token ? [actor.token] : (scene?.tokens.filter((t) => t.actorId === actor?.id) ?? []);
  if (found.length) return found.find((t) => !t.hidden)?.name ?? null;
  return actor?.type === "icon" ? actor.name : null;
}

/** A roll from Foundry's chat, reduced to what players may read. Null when it isn't a roll. */
export function readRoll(message) {
  const flags = message.flags?.["icon-system"] ?? {};
  const scene = game.scenes.get(message.speaker?.scene) ?? canvas.scene;
  if (flags.attack?.roll) {
    const { result, abilityName, targets = [] } = flags.attack;
    const names = targets.map((t) => shownName(scene, t.actorUuid, t.tokenId)).filter(Boolean);
    const told = { kind: "attack", title: abilityName || "Attack", targets: names };
    if (!result) return { ...told, outcome: "auto" };
    if (result.evaded) return { ...told, outcome: "miss", evaded: true };
    const outcome = result.total >= result.critAt ? "crit" : result.defense == null ? null : result.total >= result.defense ? "hit" : "miss";
    return { ...told, total: result.total, outcome, exceed: result.total >= result.exceedAt || !!result.forceExceed };
  }
  if (flags.damage) {
    const { amount, instances, outcome, abilityName, targets = [] } = flags.damage;
    return { kind: "damage", title: abilityName || "Damage", targets: targets.map((uuid) => shownName(scene, uuid)).filter(Boolean), total: amount, times: instances ?? 1, outcome };
  }
  if (!message.rolls?.length) return null;
  const card = new DOMParser().parseFromString(message.content ?? "", "text/html").body;
  const text = (selector) => card.querySelector(selector)?.textContent.replace(/\s+/g, " ").trim() ?? "";
  if (card.querySelector(".icon-chat-card--narrative")) {
    return { kind: "other", title: text(".icon-chat-card__action") || "Action", total: text(".icon-chat-card__value"), result: text(".icon-chat-card__outcome-label") };
  }
  if (card.querySelector(".icon-chat-card--save")) {
    return { kind: "other", title: text(".icon-chat-card__header strong") || "Save", total: text(".icon-chat-die--d20"), result: text(".icon-chat-card__result-label") };
  }
  return { kind: "other", title: plainText(message.flavor) || text(".icon-chat-card__header strong"), total: message.rolls.map((r) => `${r.formula} = ${r.total}`).join(", "), result: "" };
}

function onChatMessage(message) {
  if (!fight || !isPublic(message)) return;
  const { actor: actorId, token: tokenId, scene: sceneId, alias } = message.speaker ?? {};
  const token = game.scenes.get(sceneId)?.tokens.get(tokenId);
  const actor = token?.actor ?? game.actors.get(actorId);
  if (!actor || token?.hidden) return;
  if (FOES.includes(actor.type) && !fight.foes) return;
  const told = readRoll(message);
  if (!told) return;

  if (job && actor.id === job.actor.id) {
    job.rolled = true;
    // The player can go on to the damage, unless the attack deals none on this result.
    if (job.kind === "attack" && told.kind === "attack" && ["hit", "crit", "miss"].includes(told.outcome) && deals(told.outcome === "miss" ? job.parts?.miss : job.parts?.hit)) {
      told.damage = { who: actor.id, attack: job.attack, targets: Array.from(game.user.targets, (t) => t.id), outcome: told.outcome };
    }
  }
  emit("roll", { name: token?.name ?? alias ?? actor.name, ...told });
}

function onTurn(combat, changes) {
  if (!fight || !("turn" in changes) || combat.turn == null || combat.scene?.id !== canvas.scene?.id) return;
  const { token, actor } = combat.combatant ?? {};
  if (actor?.type === "icon" && token && !token.hidden) emit("turn", { who: actor.id, name: token.name });
}

/** Called once, on the GM's browser, with the way to send news to the helper. */
export function startFightNews(send) {
  emit = send;
  const safely = (listener) => (...args) => {
    try {
      listener(...args);
    } catch (err) {
      console.error("city-bridge | couldn't pass a roll to Discord", err); // it must never break Foundry's chat
    }
  };
  Hooks.on("createChatMessage", safely(onChatMessage));
  Hooks.on("updateCombat", safely(onTurn));
}

export const endFight = () => (fight = null);

export const fightHandlers = {
  "fight.start": {
    access: "write",
    run: ({ foes }) => {
      if (game.system.id !== "icon-system") throw new Error("Rolling from Discord only works in a world that runs the ICON system.");
      if (!canvas.scene) throw new Error("Open the fight's map in Foundry first.");
      fight = { foes: !!foes };
      return { scene: canvas.scene.name };
    },
  },
  "fight.stop": { access: "write", run: endFight },
  "fight.characters": { access: "read", run: () => playerTokens().map((t) => ({ id: t.actor.id, name: t.name })) },
  "fight.form": { access: "read", run: form },
  "fight.attack": { access: "write", run: attack },
  "fight.damage": { access: "write", run: damage },
  "fight.save": { access: "write", run: save },
};
