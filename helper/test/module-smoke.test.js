// Runs the Foundry module's handlers against a tiny fake Foundry, to catch mistakes in our own code.
// It can't prove Foundry accepts the data; the first real test on a world does that.
import { test } from "node:test";
import assert from "node:assert/strict";

let n = 0;
const settings = new Map([["city-bridge.batch", {}], ["city-bridge.batches", []], ["city-bridge.allowScripts", false]]);
class Coll extends Map {
  get contents() { return [...this.values()]; }
  getName(name) { return this.contents.find((d) => d.name === name); }
  [Symbol.iterator]() { return this.values(); }
}
function makeDoc(documentName, data, parent = null) {
  const doc = { ...data, documentName, parent, id: data._id, uuid: `${parent ? parent.uuid + "." : ""}${documentName}.${data._id}`, flags: data.flags ?? {} };
  doc.toObject = () => ({ ...data });
  doc.update = async (ch) => Object.assign(doc, ch);
  return doc;
}
const scene = makeDoc("Scene", { _id: "s1", name: "Night Market", width: 1000, height: 800, padding: 0.1, grid: { size: 100, type: 1, distance: 1, units: "" } });
scene.embedded = { Wall: new Coll(), AmbientLight: new Coll(), Note: new Coll(), Token: new Coll(), Tile: new Coll(), Drawing: new Coll() };
scene.getEmbeddedCollection = (t) => {
  if (!scene.embedded[t]) throw new Error(`no ${t}`);
  return scene.embedded[t];
};
scene.dimensions = { size: 100, sceneX: 100, sceneY: 100, sceneWidth: 1000, sceneHeight: 800 };
scene.createEmbeddedDocuments = async (t, list) => list.map((d) => { const doc = makeDoc(t, d, scene); scene.embedded[t].set(doc.id, doc); return doc; });
scene.deleteEmbeddedDocuments = async (t, ids) => ids.forEach((id) => scene.embedded[t].delete(id));
scene.updateEmbeddedDocuments = async (t, list) => list;
scene.constructor = { metadata: { embedded: {} } };

globalThis.CONST = {
  WALL_SENSE_TYPES: { NONE: 0, LIMITED: 10, NORMAL: 20 },
  WALL_MOVEMENT_TYPES: { NONE: 0, NORMAL: 20 },
  WALL_DOOR_TYPES: { NONE: 0, DOOR: 1, SECRET: 2 },
  WALL_DOOR_STATES: { CLOSED: 0, OPEN: 1, LOCKED: 2 },
  GRID_TYPES: { GRIDLESS: 0, SQUARE: 1 },
  BASE_DOCUMENT_TYPE: "base",
  DRAWING_FILL_TYPES: { NONE: 0, SOLID: 1 },
  TOKEN_DISPOSITIONS: { HOSTILE: -1 },
};
globalThis.foundry = {
  utils: {
    randomID: () => `id${++n}`,
    deepClone: (o) => structuredClone(o),
    setProperty: (o, path, v) => { const ks = path.split("."); let t = o; for (const k of ks.slice(0, -1)) t = t[k] ??= {}; t[ks.at(-1)] = v; },
    flattenObject: (o, p = "") => Object.entries(o).reduce((acc, [k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? Object.assign(acc, globalThis.foundry.utils.flattenObject(v, `${p}${k}.`)) : ((acc[`${p}${k}`] = v), acc)), {}),
  },
};
globalThis.game = {
  settings: { get: (m, k) => settings.get(`${m}.${k}`), set: async (m, k, v) => settings.set(`${m}.${k}`, v) },
  scenes: Object.assign(new Coll([["s1", scene]]), { viewed: scene, active: scene }),
  documentTypes: { Actor: ["base", "character", "foe"], Item: ["base", "ability"], JournalEntryPage: ["text", "image"] },
  world: { title: "W" }, system: { id: "icon-system", version: "1" }, version: "14.371", user: { name: "GM" },
  collections: new Map(),
  actors: new Coll(), items: new Coll(), journal: new Coll(), folders: new Coll(), tables: new Coll(), cards: new Coll(),
};
globalThis.canvas = { scene, dimensions: scene.dimensions };
globalThis.fromUuid = async (u) => (u === scene.uuid ? scene : null);

const { handlers } = await import("../../module/scripts/handlers.js");

test("walls in grid squares land inside the padding, typed and tagged", async () => {
  const r = await handlers["walls.add"].run({ units: "grid", walls: [{ points: [0, 0, 2, 0, 2, 3], type: "wall" }, { points: [1, 3, 2, 3], type: "door", locked: true }] });
  assert.equal(r.created, 3);
  const walls = scene.embedded.Wall.contents;
  assert.deepEqual(walls[0].c, [100, 100, 300, 100]);
  assert.equal(walls[2].door, 1);
  assert.equal(walls[2].ds, 2);
  assert.ok(walls.every((w) => w.flags["city-bridge"].batch));
});

test("reading the scene reports walls back in squares and skips missing types", async () => {
  const r = await handlers["scene.read"].run({ include: ["Wall", "Region"] });
  assert.equal(r.counts.Wall, 3);
  assert.equal(r.counts.Region, 0);
  assert.deepEqual(r.Wall[0].from, [0, 0]);
  assert.equal(r.Wall[2].type, "door");
});

test("delete refuses things the GM made", async () => {
  await scene.createEmbeddedDocuments("Wall", [{ _id: "gmwall", c: [0, 0, 1, 1] }]);
  const mine = scene.embedded.Wall.contents.find((w) => w.flags["city-bridge"]).id;
  const r = await handlers["placeables.delete"].run({ type: "Wall", ids: [mine, "gmwall"] });
  assert.equal(r.deleted, 1);
  assert.deepEqual(r.refused.ids, ["gmwall"]);
});

test("undo previews, then removes only tagged things", async () => {
  const preview = await handlers["batch.undo"].run({ batch: "current" });
  assert.equal(preview.wouldRemove.Wall, 2);
  assert.equal(scene.embedded.Wall.size, 3);
  await handlers["lights.add"].run({ units: "grid", lights: [{ x: 1, y: 1, dim: 4, onlyWhenDark: true }] });
  const done = await handlers["batch.undo"].run({ batch: "current", confirm: true });
  assert.equal(done.total, 3);
  assert.deepEqual(scene.embedded.Wall.contents.map((w) => w.id), ["gmwall"]);
  assert.equal(scene.embedded.AmbientLight.size, 0);
});

test("tags can't be edited away", async () => {
  await assert.rejects(handlers["placeables.update"].run({ type: "Wall", units: "grid", updates: [{ id: "gmwall", changes: { flags: { "city-bridge": { batch: "x" } } } }] }), /tags can't be changed/);
});

test("the script action is labelled so main.js can block it", () => {
  assert.equal(handlers["script.run"].access, "script");
  const writes = Object.entries(handlers).filter(([, h]) => h.access === "script").map(([k]) => k);
  assert.deepEqual(writes, ["script.run"]);
});

test("status lists type names, not numbers", async () => {
  const r = await handlers.status.run({});
  assert.deepEqual(r.documentTypes.Actor, ["character", "foe"]);
  assert.deepEqual(r.documentTypes.JournalEntryPage, ["text", "image"]);
});

test("range counts spaces from edge to edge", async () => {
  const { gapBetween } = await import("../../module/scripts/scene-utils.js");
  const at = (x, y, size = 1) => ({ x: x * 100, y: y * 100, width: size, height: size });
  assert.equal(gapBetween(at(0, 0), at(1, 1), 100), 1);
  assert.equal(gapBetween(at(0, 0), at(4, 2), 100), 4);
  assert.equal(gapBetween(at(5, 0, 2), at(0, 0), 100), 5);
  assert.equal(gapBetween(at(0, 0, 2), at(4, 0), 100), 3, "from the near edge of a big token");
});

test("what Discord hears about a roll leaves out the foe's numbers and hidden tokens", async () => {
  const { readRoll } = await import("../../module/scripts/fight.js");
  const tokens = new Coll([["a", { id: "a", name: "Guard" }], ["b", { id: "b", name: "Lurker", hidden: true }]]);
  globalThis.game.scenes.get = () => ({ tokens });
  globalThis.fromUuidSync = () => ({ type: "foe" });
  const attack = (result) => readRoll({ flags: { "icon-system": { attack: { roll: true, abilityName: "Haymaker", targets: [{ actorUuid: "x", tokenId: "a" }, { actorUuid: "y", tokenId: "b" }], ...(result && { result }) } } } });
  const numbers = { defense: 10, critAt: 20, exceedAt: 15 };
  assert.deepEqual(attack({ ...numbers, total: 16 }), { kind: "attack", title: "Haymaker", targets: ["Guard"], total: 16, outcome: "hit", exceed: true });
  assert.equal(attack({ ...numbers, total: 20 }).outcome, "crit");
  assert.equal(attack({ ...numbers, total: 9 }).outcome, "miss");
  assert.deepEqual(attack({ ...numbers, total: 18, evaded: true }), { kind: "attack", title: "Haymaker", targets: ["Guard"], outcome: "miss", evaded: true });
  assert.equal(attack().outcome, "auto");
});
