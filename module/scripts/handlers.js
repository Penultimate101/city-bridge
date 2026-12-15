// Every action the helper can ask for. Each entry says whether it reads, writes or runs a script;
// main.js refuses script actions unless the GM has ticked "Allow scripts".
//
// Everything created through the bridge is tagged with the current batch (flags.city-bridge.batch)
// so it can be listed and undone. Deleting only ever touches tagged things.

import {
  backgroundOf,
  converter,
  fogUpdate,
  generation,
  imageSize,
  nextFrame,
  sceneDims,
  setBackground,
  toGrid,
  wallPreset,
  wallTypeOf,
} from "./scene-utils.js";

export const MODULE_ID = "city-bridge";

// Document types the fixed menu may create or update. Macros, users, settings and playlists are
// left out on purpose: a macro is code the GM might later run, so it needs the script switch.
const WORLD_TYPES = ["Actor", "Item", "JournalEntry", "Folder", "RollTable", "Scene", "Cards"];
const EMBEDDED_UNDER = { JournalEntryPage: "JournalEntry", Item: "Actor", ActiveEffect: ["Actor", "Item"], TableResult: "RollTable" };
const PLACEABLES = ["Wall", "AmbientLight", "Note", "Token", "Tile", "Drawing", "AmbientSound", "Region", "MeasuredTemplate"];
const COLLECTIONS = { Actor: "actors", Item: "items", JournalEntry: "journal", Folder: "folders", RollTable: "tables", Scene: "scenes", Cards: "cards", Macro: "macros", Playlist: "playlists" };

// Type names a game system defines for a document, such as "character" or "foe". In v13+ Foundry
// keeps these as an array; older versions used an object keyed by name.
function typesOf(documentName) {
  const raw = game.documentTypes?.[documentName];
  const list = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
  return list.filter((t) => t && t !== "base" && t !== CONST.BASE_DOCUMENT_TYPE);
}

// ---------- batches and tags ----------

const BATCH_MAX_AGE = 12 * 60 * 60 * 1000;

async function currentBatch() {
  const saved = game.settings.get(MODULE_ID, "batch");
  if (saved?.id && Date.now() - (saved.lastUsed ?? 0) < BATCH_MAX_AGE) return saved;
  return startBatch(null);
}

async function startBatch(name) {
  const now = Date.now();
  const batch = {
    id: foundry.utils.randomID(),
    name: name || `Session ${new Date(now).toLocaleString()}`,
    started: now,
    lastUsed: now,
  };
  await game.settings.set(MODULE_ID, "batch", batch);
  const list = game.settings.get(MODULE_ID, "batches") ?? [];
  list.unshift({ id: batch.id, name: batch.name, started: now });
  await game.settings.set(MODULE_ID, "batches", list.slice(0, 50));
  return batch;
}

async function touchBatch(batch) {
  batch.lastUsed = Date.now();
  await game.settings.set(MODULE_ID, "batch", batch);
}

async function stamp(list) {
  const batch = await currentBatch();
  await touchBatch(batch);
  return list.map((data) => {
    data = foundry.utils.deepClone(data);
    data._id ??= foundry.utils.randomID();
    foundry.utils.setProperty(data, `flags.${MODULE_ID}`, { batch: batch.id, at: Date.now() });
    return data;
  });
}

const keepId = () => ({ keepId: true });

// A scene's things of one type, or nothing if this Foundry version doesn't have that type.
function placeablesOf(scene, type) {
  try {
    return scene.getEmbeddedCollection(type)?.contents ?? [];
  } catch {
    return [];
  }
}
const isTagged = (doc) => !!doc?.flags?.[MODULE_ID]?.batch;

async function createTagged(cls, list) {
  return cls.createDocuments(await stamp(list), keepId());
}

async function embedTagged(parent, type, list) {
  if (!list.length) return [];
  return parent.createEmbeddedDocuments(type, await stamp(list), keepId());
}

// ---------- lookup helpers ----------

async function getDoc(ref, what = "document") {
  if (!ref) throw new Error(`No ${what} given.`);
  const doc = await fromUuid(ref);
  if (!doc) throw new Error(`Could not find ${what} "${ref}". Use list_documents to find its UUID.`);
  return doc;
}

async function resolveScene(ref) {
  if (!ref) {
    const scene = canvas?.scene ?? game.scenes.viewed ?? game.scenes.active;
    if (!scene) throw new Error("No scene is open. Give a scene UUID or name.");
    return scene;
  }
  const byName = game.scenes.getName(ref);
  if (byName) return byName;
  const doc = await getDoc(ref, "scene");
  if (doc.documentName !== "Scene") throw new Error(`"${ref}" is not a scene.`);
  return doc;
}

async function resolveActor(ref) {
  const byName = game.actors.getName(ref);
  if (byName) return byName;
  let doc = await getDoc(ref, "actor");
  if (doc.documentName === "Token") doc = doc.actor;
  if (doc?.documentName !== "Actor") throw new Error(`"${ref}" is not an actor.`);
  return doc;
}

async function folderId(name, type) {
  if (!name) return null;
  const existing = game.folders.find((f) => f.type === type && f.name === name);
  if (existing) return existing.id;
  const [created] = await createTagged(Folder.implementation, [{ name, type }]);
  return created.id;
}

function brief(doc) {
  return { uuid: doc.uuid, name: doc.name, type: doc.type ?? undefined, folder: doc.folder?.name ?? undefined, madeByClaude: isTagged(doc) || undefined };
}

function cleanExport(obj) {
  delete obj._stats;
  return obj;
}

// Adds the _key fields the Foundry CLI expects when these documents are packed into a compendium.
function addKeys(obj, cls, path = null, ids = []) {
  const myIds = [...ids, obj._id];
  const collection = path ?? COLLECTIONS[cls.documentName] ?? cls.metadata?.collection;
  obj._key = `!${collection}!${myIds.join(".")}`;
  for (const [name, field] of Object.entries(cls.metadata?.embedded ?? {})) {
    const childCls = CONFIG[name]?.documentClass;
    if (!childCls || !Array.isArray(obj[field])) continue;
    for (const child of obj[field]) addKeys(child, childCls, `${collection}.${field}`, myIds);
  }
  return obj;
}

// ---------- scene summaries ----------

function summarizeScene(scene) {
  const d = sceneDims(scene);
  return {
    uuid: scene.uuid,
    name: scene.name,
    active: scene.active,
    viewed: canvas?.scene?.id === scene.id,
    background: backgroundOf(scene),
    mapSize: { width: d.sceneWidth ?? scene.width, height: d.sceneHeight ?? scene.height },
    grid: {
      type: scene.grid.type,
      size: scene.grid.size,
      distance: scene.grid.distance,
      units: scene.grid.units,
      squares: d.sceneWidth ? { columns: +(d.sceneWidth / d.size).toFixed(2), rows: +(d.sceneHeight / d.size).toFixed(2) } : undefined,
    },
    darkness: scene.environment?.darknessLevel ?? scene.darkness,
    tokenVision: scene.tokenVision,
    counts: Object.fromEntries(PLACEABLES.map((t) => [t, placeablesOf(scene, t).length])),
    madeByClaude: isTagged(scene) || undefined,
  };
}

function describePlaceable(scene, type, doc) {
  const g = (x, y) => toGrid(scene, x, y);
  const tagged = isTagged(doc) || undefined;
  switch (type) {
    case "Wall": {
      const [x1, y1, x2, y2] = doc.c;
      const a = g(x1, y1);
      const b = g(x2, y2);
      return { id: doc.id, type: wallTypeOf(doc), from: [a.gx, a.gy], to: [b.gx, b.gy], ds: doc.door ? doc.ds : undefined, madeByClaude: tagged };
    }
    case "AmbientLight": {
      const p = g(doc.x, doc.y);
      return { id: doc.id, at: [p.gx, p.gy], bright: doc.config.bright, dim: doc.config.dim, color: doc.config.color?.css ?? doc.config.color ?? null, animation: doc.config.animation?.type ?? null, hidden: doc.hidden, madeByClaude: tagged };
    }
    case "Note": {
      const p = g(doc.x, doc.y);
      return { id: doc.id, at: [p.gx, p.gy], label: doc.text || doc.entry?.name, journal: doc.entry?.uuid, page: doc.page?.uuid, madeByClaude: tagged };
    }
    case "Token": {
      const p = g(doc.x, doc.y);
      return { id: doc.id, name: doc.name, actor: doc.actor?.uuid, at: [p.gx, p.gy], hidden: doc.hidden, disposition: doc.disposition, madeByClaude: tagged };
    }
    case "Tile": {
      const p = g(doc.x, doc.y);
      return { id: doc.id, img: doc.texture?.src, at: [p.gx, p.gy], width: doc.width, height: doc.height, hidden: doc.hidden, elevation: doc.elevation, madeByClaude: tagged };
    }
    case "Drawing": {
      const p = g(doc.x, doc.y);
      return { id: doc.id, at: [p.gx, p.gy], shape: doc.shape?.type, text: doc.text || undefined, hidden: doc.hidden, madeByClaude: tagged };
    }
    default:
      return { id: doc.id, name: doc.name ?? undefined, madeByClaude: tagged };
  }
}

// ---------- the actions ----------

const read = (run) => ({ access: "read", run });
const write = (run) => ({ access: "write", run });

export const handlers = {
  status: read(async () => {
    const batch = game.settings.get(MODULE_ID, "batch");
    return {
      world: game.world.title,
      system: `${game.system.id} ${game.system.version}`,
      foundry: game.version,
      forge: typeof ForgeVTT !== "undefined" && !!ForgeVTT.usingTheForge,
      user: game.user.name,
      scriptsAllowed: !!game.settings.get(MODULE_ID, "allowScripts"),
      viewedScene: canvas?.scene ? { uuid: canvas.scene.uuid, name: canvas.scene.name } : null,
      activeScene: game.scenes.active ? { uuid: game.scenes.active.uuid, name: game.scenes.active.name } : null,
      batch: batch?.id ? { id: batch.id, name: batch.name } : null,
      documentTypes: Object.fromEntries(["Actor", "Item", "JournalEntryPage"].map((t) => [t, typesOf(t)])),
      counts: { scenes: game.scenes.size, actors: game.actors.size, items: game.items.size, journals: game.journal.size },
    };
  }),

  // ----- documents -----

  "docs.list": read(async ({ documentName, search, folder, limit = 100 }) => {
    const collection = game.collections.get(documentName);
    if (!collection) throw new Error(`Unknown document type "${documentName}".`);
    const needle = search?.toLowerCase();
    let docs = collection.contents;
    if (folder) docs = docs.filter((d) => d.folder?.name === folder);
    if (needle) docs = docs.filter((d) => d.name?.toLowerCase().includes(needle));
    return { total: docs.length, results: docs.slice(0, limit).map(brief) };
  }),

  "docs.get": read(async ({ uuid }) => {
    const doc = await getDoc(uuid);
    return cleanExport(doc.toObject());
  }),

  "docs.typeDefaults": read(async ({ documentName, type }) => {
    const cls = CONFIG[documentName]?.documentClass;
    if (!cls) throw new Error(`Unknown document type "${documentName}".`);
    const types = typesOf(documentName);
    if (!type) return { types };
    if (!types.includes(type)) throw new Error(`"${type}" is not a ${documentName} type here. Types: ${types.join(", ")}`);
    const temp = new cls({ name: "Example", type });
    return { types, system: temp.system?.toObject?.() ?? temp.toObject().system };
  }),

  "docs.create": write(async ({ documentName, data, folder }) => {
    if (!WORLD_TYPES.includes(documentName)) throw new Error(`The menu can't create ${documentName}. Allowed: ${WORLD_TYPES.join(", ")}.`);
    const cls = CONFIG[documentName].documentClass;
    const fid = documentName === "Folder" ? null : await folderId(folder, documentName);
    const list = data.map((d) => (fid && !d.folder ? { ...d, folder: fid } : d));
    const created = await createTagged(cls, list);
    return { created: created.map(brief) };
  }),

  "docs.createEmbedded": write(async ({ parentUuid, embeddedName, data }) => {
    const parent = await getDoc(parentUuid, "parent document");
    const allowed = [EMBEDDED_UNDER[embeddedName]].flat();
    if (!allowed.includes(parent.documentName)) throw new Error(`The menu can't add ${embeddedName} to a ${parent.documentName}.`);
    const created = await embedTagged(parent, embeddedName, data);
    return { parent: parent.name, created: created.map((d) => ({ uuid: d.uuid, name: d.name })) };
  }),

  "docs.update": write(async ({ updates }) => {
    const done = [];
    for (const { uuid, changes } of updates) {
      const doc = await getDoc(uuid);
      const top = doc.parent && !(doc.parent instanceof Scene) ? doc.parent : doc;
      const typeOk = WORLD_TYPES.includes(top.documentName) || PLACEABLES.includes(doc.documentName);
      if (!typeOk) throw new Error(`The menu can't change ${doc.documentName} documents.`);
      if (changes && Object.keys(foundry.utils.flattenObject(changes)).some((k) => k.startsWith(`flags.${MODULE_ID}`))) {
        throw new Error("City Bridge tags can't be changed.");
      }
      await doc.update(changes);
      done.push({ uuid: doc.uuid, name: doc.name });
    }
    return { updated: done };
  }),

  "docs.export": read(async ({ uuids, folder, documentName }) => {
    let docs = [];
    if (uuids?.length) for (const u of uuids) docs.push(await getDoc(u));
    if (folder) {
      const coll = game.collections.get(documentName);
      if (!coll) throw new Error("Give documentName with folder.");
      docs.push(...coll.contents.filter((d) => d.folder?.name === folder));
    }
    return docs.map((d) => addKeys(cleanExport(d.toObject()), d.constructor));
  }),

  // ----- files -----

  "files.upload": write(async ({ fileName, subfolder, mime, base64 }) => {
    const FP = foundry.applications?.apps?.FilePicker?.implementation ?? globalThis.FilePicker;
    const source = typeof ForgeVTT !== "undefined" && ForgeVTT.usingTheForge ? "forgevtt" : "data";
    const clean = String(subfolder || "maps").replace(/[^\w\-/ ]+/g, "_").replace(/^\/+|\/+$/g, "").replace(/\.\./g, "_");
    const dir = `city-bridge/${clean}`;
    let partial = "";
    for (const part of dir.split("/")) {
      partial = partial ? `${partial}/${part}` : part;
      try {
        await FP.createDirectory(source, partial, {});
      } catch {
        // already exists
      }
    }
    const blob = await (await fetch(`data:${mime};base64,${base64}`)).blob();
    const file = new File([blob], fileName, { type: mime });
    const res = await FP.upload(source, dir, file, {}, { notify: false });
    if (res === false || res?.status === "error") throw new Error(res?.message ?? "Upload failed. Check the Forge storage space and that the GM may upload files.");
    return { path: res?.path ?? `${dir}/${fileName}`, source };
  }),

  "image.size": read(async ({ src }) => imageSize(src)),

  "files.browse": read(async ({ path = "" }) => {
    const FP = foundry.applications?.apps?.FilePicker?.implementation ?? globalThis.FilePicker;
    const source = typeof ForgeVTT !== "undefined" && ForgeVTT.usingTheForge ? "forgevtt" : "data";
    const res = await FP.browse(source, path);
    return { source, path: res.target, folders: res.dirs, files: res.files };
  }),

  // ----- scenes -----

  "scene.create": write(async (p) => {
    let width = p.width;
    let height = p.height;
    const gridSize = p.gridSize ?? 100;
    if (p.img && (!width || !height)) {
      const size = await imageSize(p.img);
      if (!size) throw new Error(`Could not load the image "${p.img}". Check the path (upload_map returns it).`);
      width ??= size.width;
      height ??= size.height;
    }
    width ??= gridSize * 30;
    height ??= gridSize * 20;
    const data = {
      name: p.name,
      width,
      height,
      padding: p.padding ?? 0.1,
      grid: {
        size: gridSize,
        type: p.gridType === "none" ? CONST.GRID_TYPES.GRIDLESS : CONST.GRID_TYPES.SQUARE,
        distance: p.gridDistance ?? 1,
        units: p.gridUnits ?? "",
      },
      tokenVision: p.tokenVision ?? true,
      environment: { darknessLevel: p.darkness ?? 0 },
      navigation: p.navigation ?? false,
      folder: await folderId(p.folder, "Scene"),
    };
    if (generation() < 14 && p.img) data.background = { src: p.img };
    const [scene] = await createTagged(Scene.implementation, [data]);
    await setBackground(scene, { src: p.img, offsetX: p.offsetX, offsetY: p.offsetY, color: p.backgroundColor });
    if (p.fogExploration !== undefined) await scene.update(fogUpdate(p.fogExploration));
    if (p.view ?? true) await scene.view();
    return summarizeScene(scene);
  }),

  "scene.update": write(async ({ sceneUuid, name, img, gridSize, gridDistance, gridUnits, offsetX, offsetY, backgroundColor, darkness, tokenVision, fogExploration, padding, navigation }) => {
    const scene = await resolveScene(sceneUuid);
    const update = {};
    if (name !== undefined) update.name = name;
    if (gridSize !== undefined) update["grid.size"] = gridSize;
    if (gridDistance !== undefined) update["grid.distance"] = gridDistance;
    if (gridUnits !== undefined) update["grid.units"] = gridUnits;
    if (darkness !== undefined) update["environment.darknessLevel"] = darkness;
    if (tokenVision !== undefined) update.tokenVision = tokenVision;
    if (padding !== undefined) update.padding = padding;
    if (navigation !== undefined) update.navigation = navigation;
    if (fogExploration !== undefined) Object.assign(update, fogUpdate(fogExploration));
    if (img) {
      const size = await imageSize(img);
      if (size) Object.assign(update, { width: size.width, height: size.height });
    }
    if (Object.keys(update).length) await scene.update(update);
    await setBackground(scene, { src: img, offsetX, offsetY, color: backgroundColor });
    return summarizeScene(scene);
  }),

  "scene.read": read(async ({ sceneUuid, include = [], onlyMine = false, limit = 500 }) => {
    const scene = await resolveScene(sceneUuid);
    const out = summarizeScene(scene);
    for (const type of include) {
      if (!PLACEABLES.includes(type)) continue;
      let docs = placeablesOf(scene, type);
      if (onlyMine) docs = docs.filter(isTagged);
      out[type] = docs.slice(0, limit).map((d) => describePlaceable(scene, type, d));
    }
    return out;
  }),

  "scene.view": write(async ({ sceneUuid }) => {
    const scene = await resolveScene(sceneUuid);
    await scene.view();
    return { viewing: scene.name };
  }),

  "scene.activate": write(async ({ sceneUuid }) => {
    const scene = await resolveScene(sceneUuid);
    await scene.activate();
    return { active: scene.name, note: "Players are now on this scene." };
  }),

  // Takes a picture of the scene as the GM sees it, zoomed to fit, optionally with the walls layer
  // showing. Capture approach follows DimitroffVodka/foundry-mcp-live (MIT).
  "scene.screenshot": read(async ({ sceneUuid, showWalls = true, maxSize = 1600, region }) => {
    const scene = await resolveScene(sceneUuid);
    if (canvas?.scene?.id !== scene.id) {
      await scene.view(); // resolves once the canvas has drawn the scene
    }
    const renderer = canvas.app.renderer;
    const d = canvas.dimensions;
    const screenW = renderer.screen.width;
    const screenH = renderer.screen.height;
    const before = { x: canvas.stage.pivot.x, y: canvas.stage.pivot.y, scale: canvas.stage.scale.x };
    const prevLayer = canvas.activeLayer;

    let box = { x: d.sceneX, y: d.sceneY, w: d.sceneWidth, h: d.sceneHeight };
    if (region) {
      const c = converter(scene, "grid");
      box = { x: c.x(region.x), y: c.y(region.y), w: c.len(region.w), h: c.len(region.h) };
    }
    const scale = Math.min(screenW / box.w, screenH / box.h) * 0.98;
    canvas.pan({ x: box.x + box.w / 2, y: box.y + box.h / 2, scale });
    if (showWalls) canvas.walls.activate();
    await nextFrame();
    await nextFrame();

    const rt = PIXI.RenderTexture.create({ width: screenW, height: screenH, resolution: 1 });
    let source;
    try {
      renderer.render(canvas.stage, { renderTexture: rt, clear: true });
      source = renderer.extract.canvas(rt);
    } finally {
      rt.destroy(true);
      prevLayer?.activate?.();
      canvas.pan(before);
    }

    // Crop to the map and shrink to maxSize on the long side.
    const cropW = box.w * scale;
    const cropH = box.h * scale;
    const cropX = (screenW - cropW) / 2;
    const cropY = (screenH - cropH) / 2;
    const shrink = Math.min(1, maxSize / Math.max(cropW, cropH));
    const out = document.createElement("canvas");
    out.width = Math.round(cropW * shrink);
    out.height = Math.round(cropH * shrink);
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, out.width, out.height);
    const base64 = out.toDataURL("image/jpeg", 0.8).split(",")[1];
    return {
      image: base64,
      mimeType: "image/jpeg",
      width: out.width,
      height: out.height,
      pixelsPerSquare: +(d.size * scale * shrink).toFixed(2),
      note: "Grid square (0,0) is the top-left of the picture.",
    };
  }),

  // ----- placeables -----

  "walls.add": write(async ({ sceneUuid, units, walls }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = [];
    for (const w of walls) {
      const pts = w.points;
      if (pts.length < 4 || pts.length % 2) throw new Error("Each wall needs points as x,y pairs, at least two points.");
      const preset = wallPreset(w.type ?? "wall");
      const segs = [];
      for (let i = 0; i + 3 < pts.length; i += 2) segs.push([pts[i], pts[i + 1], pts[i + 2], pts[i + 3]]);
      if (w.closed && pts.length >= 6) segs.push([pts[pts.length - 2], pts[pts.length - 1], pts[0], pts[1]]);
      for (const [x1, y1, x2, y2] of segs) {
        const seg = { c: [c.x(x1), c.y(y1), c.x(x2), c.y(y2)], ...preset };
        if (w.open && preset.door) seg.ds = CONST.WALL_DOOR_STATES.OPEN;
        if (w.locked && preset.door) seg.ds = CONST.WALL_DOOR_STATES.LOCKED;
        if (seg.c[0] === seg.c[2] && seg.c[1] === seg.c[3]) continue;
        data.push(seg);
      }
    }
    const created = await embedTagged(scene, "Wall", data);
    return { scene: scene.name, created: created.length };
  }),

  "lights.add": write(async ({ sceneUuid, units, lights }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = lights.map((l) => ({
      x: c.x(l.x),
      y: c.y(l.y),
      hidden: l.hidden ?? false,
      walls: l.blockedByWalls ?? true,
      rotation: l.rotation ?? 0,
      config: {
        bright: l.bright ?? 2,
        dim: l.dim ?? 4,
        color: l.color ?? null,
        alpha: l.alpha ?? 0.5,
        angle: l.angle ?? 360,
        luminosity: l.luminosity ?? 0.5,
        animation: { type: l.animation && l.animation !== "none" ? l.animation : null, speed: l.speed ?? 5, intensity: l.intensity ?? 5 },
        darkness: l.onlyWhenDark ? { min: 0.5, max: 1 } : { min: 0, max: 1 },
      },
    }));
    const created = await embedTagged(scene, "AmbientLight", data);
    return { scene: scene.name, created: created.length };
  }),

  "notes.add": write(async ({ sceneUuid, units, notes }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = [];
    for (const n of notes) {
      let entry = null;
      let page = null;
      if (n.journal) {
        entry = game.journal.getName(n.journal) ?? (await getDoc(n.journal, "journal"));
        if (entry.documentName === "JournalEntryPage") {
          page = entry;
          entry = entry.parent;
        }
      }
      if (n.page && entry) page = entry.pages.getName(n.page) ?? entry.pages.get(n.page) ?? page;
      data.push({
        x: c.x(n.x),
        y: c.y(n.y),
        entryId: entry?.id ?? null,
        pageId: page?.id ?? null,
        text: n.label ?? "",
        iconSize: n.iconSize ?? 40,
        texture: { src: n.icon ?? "icons/svg/book.svg" },
        global: n.global ?? false,
      });
    }
    const created = await embedTagged(scene, "Note", data);
    return { scene: scene.name, created: created.length };
  }),

  "tokens.add": write(async ({ sceneUuid, units, tokens }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = [];
    for (const t of tokens) {
      const actor = await resolveActor(t.actor);
      const td = await actor.getTokenDocument({ x: c.x(t.x), y: c.y(t.y), hidden: t.hidden ?? false }, { parent: scene });
      const obj = td.toObject();
      if (t.name) obj.name = t.name;
      if (t.elevation !== undefined) obj.elevation = t.elevation;
      if (t.disposition) obj.disposition = CONST.TOKEN_DISPOSITIONS[t.disposition.toUpperCase()] ?? obj.disposition;
      delete obj._id;
      data.push(obj);
    }
    const created = await embedTagged(scene, "Token", data);
    return { scene: scene.name, created: created.map((t) => ({ id: t.id, name: t.name })) };
  }),

  "tiles.add": write(async ({ sceneUuid, units, tiles }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = [];
    for (const t of tiles) {
      let w = t.width !== undefined ? c.len(t.width) : undefined;
      let h = t.height !== undefined ? c.len(t.height) : undefined;
      if (w === undefined || h === undefined) {
        const size = await imageSize(t.img);
        w ??= size?.width ?? c.size;
        h ??= size?.height ?? c.size;
      }
      data.push({ texture: { src: t.img }, x: c.x(t.x), y: c.y(t.y), width: w, height: h, hidden: t.hidden ?? false, elevation: t.elevation ?? 0, rotation: t.rotation ?? 0, alpha: t.alpha ?? 1 });
    }
    const created = await embedTagged(scene, "Tile", data);
    return { scene: scene.name, created: created.length };
  }),

  "drawings.add": write(async ({ sceneUuid, units, drawings }) => {
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const data = drawings.map((dr) => {
      const base = {
        author: game.user.id,
        hidden: dr.hidden ?? true,
        fillType: dr.fillColor ? CONST.DRAWING_FILL_TYPES.SOLID : CONST.DRAWING_FILL_TYPES.NONE,
        fillColor: dr.fillColor ?? "#000000",
        fillAlpha: dr.fillAlpha ?? 0.3,
        strokeWidth: dr.strokeWidth ?? 4,
        strokeColor: dr.strokeColor ?? "#ffffff",
        strokeAlpha: 0.8,
        text: dr.text ?? "",
        fontSize: dr.fontSize ?? Math.round(c.size * 0.4),
        textColor: dr.textColor ?? "#ffffff",
      };
      if (dr.shape === "polygon") {
        const xs = [];
        const ys = [];
        for (let i = 0; i < dr.points.length; i += 2) {
          xs.push(c.x(dr.points[i]));
          ys.push(c.y(dr.points[i + 1]));
        }
        const x0 = Math.min(...xs);
        const y0 = Math.min(...ys);
        const pts = xs.flatMap((x, i) => [x - x0, ys[i] - y0]);
        return { ...base, x: x0, y: y0, shape: { type: "p", points: pts, width: Math.max(...xs) - x0, height: Math.max(...ys) - y0 } };
      }
      return { ...base, x: c.x(dr.x), y: c.y(dr.y), shape: { type: dr.shape === "ellipse" ? "e" : "r", width: c.len(dr.width), height: c.len(dr.height) } };
    });
    const created = await embedTagged(scene, "Drawing", data);
    return { scene: scene.name, created: created.length };
  }),

  "placeables.update": write(async ({ sceneUuid, type, units, updates }) => {
    if (!PLACEABLES.includes(type)) throw new Error(`Unknown placeable type "${type}".`);
    const scene = await resolveScene(sceneUuid);
    const c = converter(scene, units);
    const list = updates.map((u) => {
      const out = { ...u.changes, _id: u.id };
      if (u.x !== undefined) out.x = c.x(u.x);
      if (u.y !== undefined) out.y = c.y(u.y);
      if (u.points && type === "Wall") out.c = [c.x(u.points[0]), c.y(u.points[1]), c.x(u.points[2]), c.y(u.points[3])];
      if (u.wallType && type === "Wall") Object.assign(out, wallPreset(u.wallType));
      if (Object.keys(foundry.utils.flattenObject(out)).some((k) => k.startsWith(`flags.${MODULE_ID}`))) throw new Error("City Bridge tags can't be changed.");
      return out;
    });
    const updated = await scene.updateEmbeddedDocuments(type, list);
    return { scene: scene.name, updated: updated.length };
  }),

  "placeables.delete": write(async ({ sceneUuid, type, ids }) => {
    if (!PLACEABLES.includes(type)) throw new Error(`Unknown placeable type "${type}".`);
    const scene = await resolveScene(sceneUuid);
    const coll = scene.getEmbeddedCollection(type);
    const mine = [];
    const refused = [];
    for (const id of ids) {
      const doc = coll.get(id);
      if (!doc) continue;
      (isTagged(doc) ? mine : refused).push(id);
    }
    if (mine.length) await scene.deleteEmbeddedDocuments(type, mine);
    return {
      deleted: mine.length,
      refused: refused.length ? { ids: refused, reason: "Not made by Claude. Only the GM (or the script switch) can delete these." } : undefined,
    };
  }),

  // ----- batches and undo -----

  "batch.start": write(async ({ name }) => {
    const b = await startBatch(name);
    return { id: b.id, name: b.name };
  }),

  "batch.list": read(async () => {
    const list = game.settings.get(MODULE_ID, "batches") ?? [];
    const counts = Object.fromEntries(list.map((b) => [b.id, 0]));
    for (const { doc } of findTagged(null)) {
      const id = doc.flags[MODULE_ID].batch;
      if (id in counts) counts[id]++;
    }
    const current = game.settings.get(MODULE_ID, "batch")?.id;
    return list.map((b) => ({ ...b, started: new Date(b.started).toLocaleString(), things: counts[b.id], current: b.id === current || undefined }));
  }),

  "batch.undo": write(async ({ batch, sceneUuid, confirm = false }) => {
    let id = batch;
    if (batch === "current") id = game.settings.get(MODULE_ID, "batch")?.id;
    const list = game.settings.get(MODULE_ID, "batches") ?? [];
    const named = list.find((b) => b.name === batch);
    if (named) id = named.id;
    const scene = sceneUuid ? await resolveScene(sceneUuid) : null;
    const found = findTagged(id === "all" ? null : id, scene);
    const plan = {};
    for (const { doc } of found) plan[doc.documentName] = (plan[doc.documentName] ?? 0) + 1;
    if (!confirm) return { wouldRemove: plan, total: found.length, note: "Nothing removed yet. Call again with confirm: true once the GM agrees." };

    // Embedded first, then world documents, folders last.
    const byParent = new Map();
    const top = [];
    for (const { doc } of found) {
      if (doc.parent) {
        const key = `${doc.parent.uuid}|${doc.documentName}`;
        if (!byParent.has(key)) byParent.set(key, { parent: doc.parent, type: doc.documentName, ids: [] });
        byParent.get(key).ids.push(doc.id);
      } else top.push(doc);
    }
    const topUuids = new Set(top.map((d) => d.uuid));
    for (const { parent, type, ids } of byParent.values()) {
      if (topUuids.has(parent.uuid)) continue; // the whole parent goes anyway
      await parent.deleteEmbeddedDocuments(type, ids);
    }
    top.sort((a, b) => (a.documentName === "Folder") - (b.documentName === "Folder"));
    for (const doc of top) {
      if (doc.documentName === "Folder") {
        if (doc.contents?.length || doc.children?.length) continue; // keep folders that still hold the GM's own things
        await doc.delete({ deleteSubfolders: false, deleteContents: false });
      } else await doc.delete();
    }
    return { removed: plan, total: found.length };
  }),

  // ----- the script switch -----

  "script.run": {
    access: "script",
    run: async ({ code }) => {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction("tag", code);
      console.warn(`${MODULE_ID} | running a script from Claude:\n${code}`);
      // `tag(list)` lets a script tag data it creates so undo can find it.
      const result = await fn(stamp);
      try {
        return JSON.parse(JSON.stringify(result ?? null));
      } catch {
        return String(result);
      }
    },
  },
};

// Everything tagged with a batch (or any batch when id is null), optionally on one scene only.
function findTagged(id, onlyScene = null) {
  const match = (doc) => isTagged(doc) && (id === null || doc.flags[MODULE_ID].batch === id);
  const out = [];
  const scenes = onlyScene ? [onlyScene] : game.scenes.contents;
  for (const scene of scenes) {
    if (!onlyScene && match(scene)) out.push({ doc: scene });
    for (const type of PLACEABLES) for (const doc of placeablesOf(scene, type)) if (match(doc)) out.push({ doc });
  }
  if (onlyScene) return out;
  for (const name of ["actors", "items", "journal", "folders", "tables", "cards"]) {
    for (const doc of game[name] ?? []) {
      if (match(doc)) out.push({ doc });
      for (const coll of Object.values(doc.constructor.metadata.embedded ?? {})) {
        for (const child of doc[coll] ?? []) if (match(child)) out.push({ doc: child });
      }
    }
  }
  return out;
}

