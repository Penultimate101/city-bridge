// Scene geometry and version differences between Foundry v13 and v14.
// sceneDims/converter, the v14 Level background handling and the wall presets follow
// joemasar/foundry-mcp (MIT); the v14 fog and texture-offset fields follow
// DimitroffVodka/foundry-mcp-live (MIT). See THIRD_PARTY_NOTICES.md.

export const generation = () => Number(game.release?.generation ?? String(game.version).split(".")[0]);

/** Scene dimensions: grid size and where the map starts inside the padding. */
export function sceneDims(scene) {
  if (canvas?.scene?.id === scene.id && canvas.dimensions) return canvas.dimensions;
  try {
    if (scene.dimensions?.size) return scene.dimensions;
  } catch {}
  if (typeof scene.getDimensions === "function") {
    try {
      return scene.getDimensions();
    } catch {}
  }
  const size = scene.grid.size;
  return {
    size,
    sceneX: Math.ceil((scene.padding * scene.width) / size) * size,
    sceneY: Math.ceil((scene.padding * scene.height) / size) * size,
    sceneWidth: scene.width,
    sceneHeight: scene.height,
  };
}

/**
 * Converts coordinates. "grid": squares counted from the map's top-left corner, starting at 0
 * (fractions allowed; 0 is the top-left grid line). "pixels": raw scene pixels, padding included.
 * "image": pixels on the map image itself, before padding.
 */
export function converter(scene, units = "grid") {
  const d = sceneDims(scene);
  const size = d.size ?? scene.grid.size;
  const ox = d.sceneX ?? 0;
  const oy = d.sceneY ?? 0;
  if (units === "pixels") return { x: (v) => Math.round(v), y: (v) => Math.round(v), len: (v) => Math.round(v), size, d };
  if (units === "image") return { x: (v) => Math.round(ox + v), y: (v) => Math.round(oy + v), len: (v) => Math.round(v), size, d };
  return { x: (v) => Math.round(ox + v * size), y: (v) => Math.round(oy + v * size), len: (v) => Math.round(v * size), size, d };
}

/** Pixel position back to grid squares, for reading scenes. */
export function toGrid(scene, x, y) {
  const d = sceneDims(scene);
  const size = d.size ?? scene.grid.size;
  return { gx: +((x - (d.sceneX ?? 0)) / size).toFixed(2), gy: +((y - (d.sceneY ?? 0)) / size).toFixed(2) };
}

/** Wall settings for each plain-language wall type. */
export function wallPreset(type = "wall") {
  const S = CONST.WALL_SENSE_TYPES;
  const M = CONST.WALL_MOVEMENT_TYPES;
  const D = CONST.WALL_DOOR_TYPES;
  switch (type) {
    case "wall":
      return { move: M.NORMAL, sight: S.NORMAL, light: S.NORMAL, sound: S.NORMAL, door: D.NONE };
    case "door":
      return { move: M.NORMAL, sight: S.NORMAL, light: S.NORMAL, sound: S.NORMAL, door: D.DOOR };
    case "secret-door":
      return { move: M.NORMAL, sight: S.NORMAL, light: S.NORMAL, sound: S.NORMAL, door: D.SECRET };
    case "window": // blocks movement, lets sight and light through, muffles sound
      return { move: M.NORMAL, sight: S.NONE, light: S.NONE, sound: S.LIMITED, door: D.NONE };
    case "terrain": // low walls, hedges, crowds: one layer is see-through, two block sight
      return { move: M.NORMAL, sight: S.LIMITED, light: S.LIMITED, sound: S.LIMITED, door: D.NONE };
    case "invisible": // blocks movement only, such as a force field
      return { move: M.NORMAL, sight: S.NONE, light: S.NONE, sound: S.NONE, door: D.NONE };
    case "ethereal": // blocks sight and light, not movement, such as a curtain or smoke
      return { move: M.NONE, sight: S.NORMAL, light: S.NORMAL, sound: S.NONE, door: D.NONE };
    default:
      throw new Error(`Unknown wall type "${type}". Use wall, door, secret-door, window, terrain, invisible or ethereal.`);
  }
}

export function wallTypeOf(w) {
  const S = CONST.WALL_SENSE_TYPES;
  const D = CONST.WALL_DOOR_TYPES;
  if (w.door === D.DOOR) return "door";
  if (w.door === D.SECRET) return "secret-door";
  if (w.move && w.sight === S.NONE && w.sound === S.LIMITED) return "window";
  if (w.move && w.sight === S.NONE) return "invisible";
  if (!w.move && w.sight) return "ethereal";
  if (w.sight === S.LIMITED) return "terrain";
  return "wall";
}

/** The Level that holds the background in v14, or null in v13. */
export function firstLevel(scene) {
  return scene.levels?.contents?.[0] ?? scene.firstLevel ?? null;
}

export function backgroundOf(scene) {
  return firstLevel(scene)?.background?.src ?? scene.background?.src ?? null;
}

/**
 * Sets the background image and, optionally, nudges it so the drawn grid lines up with Foundry's
 * grid. In v13 these live on the scene; in v14 on its first Level.
 */
export async function setBackground(scene, { src, offsetX, offsetY, color } = {}) {
  const level = firstLevel(scene);
  if (level) {
    const update = {};
    if (src !== undefined) update["background.src"] = src;
    if (color !== undefined) update["background.color"] = color;
    if (offsetX !== undefined) update["textures.offsetX"] = offsetX;
    if (offsetY !== undefined) update["textures.offsetY"] = offsetY;
    if (Object.keys(update).length) await level.update(update);
    return;
  }
  const update = {};
  if (src !== undefined) update["background.src"] = src;
  if (color !== undefined) update.backgroundColor = color;
  if (offsetX !== undefined) update["background.offsetX"] = offsetX;
  if (offsetY !== undefined) update["background.offsetY"] = offsetY;
  if (Object.keys(update).length) await scene.update(update);
}

/** Fog-of-war exploration on or off, in whichever shape this Foundry version wants. */
export function fogUpdate(on) {
  return generation() >= 14 ? { "fog.mode": on ? 1 : 0 } : { "fog.exploration": !!on };
}

/** Image size in pixels, read by loading it in the browser. */
export function imageSize(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

/** Spaces between two tokens on a square grid, counted from edge to edge the way ICON counts range. */
export function gapBetween(a, b, size) {
  const gap = (at, length, otherAt, otherLength) => Math.max(0, otherAt - (at + length) + 1, at - (otherAt + otherLength) + 1);
  return Math.max(
    gap(Math.round(a.x / size), a.width, Math.round(b.x / size), b.width),
    gap(Math.round(a.y / size), a.height, Math.round(b.y / size), b.height),
  );
}
