// Reads Universal VTT files (.dd2vtt, .df2vtt, .uvtt), which Dungeondraft, DungeonFog, Dungeon
// Alchemist and many map makers export with walls, doors and lights already traced.
// Pure functions, so they can be tested without Foundry. Written from the format as published by
// Dungeondraft (format 0.2 and 0.3).

/** Parses the file text and checks it has what we need. */
export function parseUvtt(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("This doesn't look like a Universal VTT file: it isn't JSON.");
  }
  const res = data.resolution;
  if (!res?.pixels_per_grid || !res?.map_size) throw new Error("This Universal VTT file has no resolution section, so its walls can't be placed.");
  return data;
}

/** "ffeccd8b" or "eccd8b" to "#eccd8b". Dungeondraft writes alpha first (AARRGGBB). */
export function uvttColor(c) {
  if (typeof c !== "string") return null;
  const hex = c.replace(/^#/, "");
  if (hex.length === 8) return `#${hex.slice(2)}`;
  if (hex.length === 6) return `#${hex}`;
  return null;
}

/**
 * Converts the file into walls and lights in image pixels (0,0 = the image's top-left corner).
 * @param {object} data parsed file
 * @param {{scale?: number, gridDistance?: number, includeObjects?: boolean}} [opts]
 *   scale: image pixels per file pixel, when the image used is a different size from the export.
 *   gridDistance: scene distance per square, so light ranges come out in scene units.
 */
export function uvttToScene(data, { scale = 1, gridDistance = 1, includeObjects = true } = {}) {
  const ppg = data.resolution.pixels_per_grid;
  const ox = data.resolution.map_origin?.x ?? 0;
  const oy = data.resolution.map_origin?.y ?? 0;
  const px = (p) => [Math.round((p.x - ox) * ppg * scale), Math.round((p.y - oy) * ppg * scale)];

  const walls = [];
  const addLines = (lines, type) => {
    for (const line of lines ?? []) {
      if (!Array.isArray(line) || line.length < 2) continue;
      walls.push({ points: line.flatMap(px), type });
    }
  };
  addLines(data.line_of_sight, "wall");
  if (includeObjects) addLines(data.objects_line_of_sight, "wall");

  for (const p of data.portals ?? []) {
    if (!Array.isArray(p.bounds) || p.bounds.length < 2) continue;
    walls.push({ points: [...px(p.bounds[0]), ...px(p.bounds[1])], type: "door", open: p.closed === false });
  }

  const lights = (data.lights ?? []).map((l) => {
    const [x, y] = px(l.position);
    const dim = +(l.range * gridDistance).toFixed(2);
    return { x, y, dim, bright: +(dim / 2).toFixed(2), color: uvttColor(l.color), alpha: Math.min(1, Math.max(0.1, (l.intensity ?? 1) * 0.5)) };
  });

  return {
    gridSize: Math.round(ppg * scale),
    mapSquares: { columns: data.resolution.map_size.x, rows: data.resolution.map_size.y },
    imageSize: { width: Math.round(data.resolution.map_size.x * ppg * scale), height: Math.round(data.resolution.map_size.y * ppg * scale) },
    walls,
    lights,
    hasImage: typeof data.image === "string" && data.image.length > 100,
    counts: {
      walls: walls.filter((w) => w.type === "wall").length,
      doors: walls.filter((w) => w.type === "door").length,
      lights: lights.length,
    },
  };
}

/** The picture embedded in the file, as base64 with its type. */
export function uvttImage(data) {
  if (typeof data.image !== "string") return null;
  const raw = data.image.replace(/^data:[^;]+;base64,/, "");
  const head = Buffer.from(raw.slice(0, 24), "base64");
  let mime = "image/png";
  if (head[0] === 0xff && head[1] === 0xd8) mime = "image/jpeg";
  else if (head.toString("ascii", 0, 4) === "RIFF") mime = "image/webp";
  return { base64: raw, mime };
}
