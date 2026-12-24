// A fight played from Discord: a fake bot and a fake Foundry around the real conversation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Fight, describe } from "../src/fight.js";

const CHANNEL = "111111111111111111";
const SAM = "444444444444444444";
const KIM = "555555555555555555";
const FORM = {
  name: "Mei",
  attacks: [{ id: "a1", name: "Haymaker", note: "1 action, Range 2" }, { id: "light", name: "Light Attack" }],
  targets: [{ id: "t1", name: "Guard", note: "1 space away" }, { id: "t2", name: "Guard", note: "4 spaces away" }],
};

function table(over = {}) {
  const log = { posts: [], answers: [], edits: [], late: [], asked: [], page: [] };
  const answers = {
    "fight.start": () => ({ scene: "Vault" }),
    "fight.characters": () => [{ id: "mei", name: "Mei" }, { id: "oz", name: "Oz" }],
    "fight.form": () => FORM,
    "fight.attack": () => ({ rolled: true }),
    "fight.damage": () => ({ rolled: true }),
    "fight.save": () => ({ rolled: true }),
    "fight.stop": () => null,
    ...over,
  };
  const bot = {
    post: async (channel, m) => (log.posts.push({ channel, ...m }), { id: String(log.posts.length) }),
    answer: async (i, body) => void log.answers.push(body),
    edit: async (channel, id, m) => void log.edits.push({ id, ...m }),
    editAnswer: async (i, m) => void log.late.push(m.content),
  };
  const foundry = async (action, params) => (log.asked.push([action, params]), answers[action](params));
  const fight = new Fight({ bot, foundry, onPost: (m, who, text) => log.page.push(`${who}: ${text}`) });
  const press = async (custom_id, { user = SAM, values } = {}) => {
    await fight.click({ data: { custom_id, values }, member: { user: { id: user } }, channel_id: CHANNEL, message: { id: "9" } });
    return log.answers.at(-1);
  };
  return { fight, log, press };
}
const ids = (answer) => answer.data.components.flatMap((r) => r.components).map((c) => c.custom_id);
const labelled = (answer, label) => answer.data.components.flatMap((r) => r.components).find((c) => c.label === label)?.custom_id;

test("a player attacks and rolls the damage", async () => {
  const { fight, log, press } = table();
  await fight.start({ channel: CHANNEL });
  const [attack] = log.posts[0].components[0].components;

  const who = await press(attack.custom_id);
  assert.equal(who.type, 4);
  assert.equal(who.data.flags, 64, "only the player sees it");
  const form = await press(labelled(who, "Mei"));
  assert.equal(form.type, 7);
  const [abilities, targets, mods, go] = ids(form);
  assert.deepEqual(form.data.components[1].components[0].options.map((o) => [o.label, o.description]), [["Guard", "1 space away"], ["Guard", "4 spaces away"]]);

  assert.match((await press(go)).data.content, /Pick an attack and a target first/);
  assert.equal((await press(abilities, { values: ["a1"] })).type, 6);
  await press(targets, { values: ["t2"] });
  await press(mods, { values: ["-2"] });
  assert.match((await press(go, { user: KIM })).data.content, /closed/, "nobody else can use Sam's picks");
  await press(go);
  assert.deepEqual(log.asked.at(-1), ["fight.attack", { who: "mei", attack: "a1", target: "t2", boons: 0, curses: 2 }]);
  assert.equal(log.late.at(-1), "Rolled.");
  assert.match((await press(go)).data.content, /closed/, "one press, one roll");

  const damage = { who: "mei", attack: "a1", targets: ["t2"], outcome: "hit" };
  await fight.hear({ event: "roll", name: "Mei", kind: "attack", title: "Haymaker", targets: ["Guard"], total: 17, outcome: "hit", exceed: true, damage });
  assert.equal(log.posts.at(-1).content, "🎲 **Mei**, Haymaker against Guard: 17, **hit, exceed**");
  assert.deepEqual(log.page, ["Mei: Haymaker against Guard: 17, hit, exceed"]);
  const button = log.posts.at(-1).components[0].components[0].custom_id;
  await press(button);
  assert.deepEqual(log.asked.at(-1), ["fight.damage", damage]);
  assert.deepEqual(log.edits, [{ id: "9", components: [] }]);
  assert.match((await press(button)).data.content, /rolled already/);

  // Next time their character and last picks are filled in.
  const again = await press(attack.custom_id);
  assert.equal(again.data.components[1].components[0].options.find((o) => o.default).value, "t2");
});

test("a turn's buttons know whose turn it is, and saves list the statuses", async () => {
  const { fight, log, press } = table({ "fight.form": () => ({ name: "Oz", blessed: true, saves: [{ id: "e1", name: "Dazed" }] }) });
  await fight.start({ channel: CHANNEL });
  await fight.hear({ event: "turn", who: "oz", name: "Oz" });
  assert.equal(log.posts.at(-1).content, "▶️ **Oz**, it's your turn.");
  const form = await press(log.posts.at(-1).components[0].components[1].custom_id);
  assert.deepEqual(log.asked.at(-1), ["fight.form", { who: "oz", kind: "save" }]);
  const [, , blessing, go] = ids(form);
  await press(blessing, { values: ["yes"] });
  await press(go);
  assert.deepEqual(log.asked.at(-1), ["fight.save", { who: "oz", status: "e1", blessing: true, boons: 0, curses: 0 }]);
});

test("problems reach the right person in plain words", async () => {
  const gone = table({ "fight.characters": () => { throw new Error("Foundry is not connected. Open the world, and check the pairing code."); } });
  await gone.fight.start({ channel: CHANNEL });
  assert.equal((await gone.press("fight:open:attack:")).data.content, "Foundry isn't answering. Tell your GM.");

  const off = table({ "fight.attack": () => ({ rolled: false }), "fight.damage": () => { throw new Error("That target isn't on the map any more. Pick again."); } });
  await off.fight.start({ channel: CHANNEL });
  await off.fight.hear({ event: "roll", name: "Mei", kind: "attack", title: "Haymaker", total: 12, outcome: "hit", damage: { who: "mei", attack: "a1", targets: ["t1"], outcome: "hit" } });
  const button = off.log.posts.at(-1).components[0].components[0].custom_id;
  await off.press(button);
  assert.match(off.log.late.at(-1), /isn't on the map/);
  assert.equal(off.log.edits.length, 0, "the button stays for another try");
  await off.press(button);
  assert.equal(off.log.asked.filter(([a]) => a === "fight.damage").length, 2);

  await off.fight.stop();
  assert.equal((await off.press("fight:open:attack:")).data.content, "This fight is over.");
  const before = off.log.posts.length;
  await off.fight.hear({ event: "turn", who: "mei", name: "Mei" });
  assert.equal(off.log.posts.length, before);

  const old = table({ "fight.start": () => { throw new Error('Unknown action "fight.start". The module and helper versions may not match; update both.'); } });
  await assert.rejects(old.fight.start({ channel: CHANNEL }), /Update the City Bridge module/);
  assert.equal(old.fight.state.on, false);
});

test("rolls read well, and names can't format or ping", () => {
  assert.equal(describe({ kind: "attack", title: "Hades", targets: ["Ghoul"], outcome: "auto" }), "Hades against Ghoul: **auto-hit**");
  assert.equal(describe({ kind: "attack", title: "Jab", targets: [], total: undefined, outcome: "miss", evaded: true }), "Jab: **evaded**");
  assert.equal(describe({ kind: "damage", title: "Jab", targets: ["A", "B"], total: 4, times: 3, outcome: "area" }), "Jab against A, B: **4 damage**, 3 times (area)");
  assert.equal(describe({ kind: "other", title: "Save vs Dazed", total: "14", result: "Failed — Dazed persists." }), "Save vs Dazed: 14, **Failed, Dazed persists.**");
  assert.equal(describe({ kind: "other", title: "**x**", total: "1" }), "\\*\\*x\\*\\*: 1");
});
