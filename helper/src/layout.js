// Turns rooms drawn as rectangles of grid squares into walls, doors and windows.
// Pure functions, so they can be tested without Foundry.
//
// Coordinates are grid squares from the map's top-left, starting at 0. A room {x:2, y:3, w:4, h:2}
// covers columns 2-5 and rows 3-4. Walls run along grid lines. Rooms that share a `group` are one
// space (an L-shaped room is two rectangles in one group), so no wall is drawn between them.

const SIDES = ["n", "s", "e", "w"];

const edgeKey = (dir, x, y) => `${dir}:${x}:${y}`;

/** The unit grid-line edge on one side of a square. */
function sideEdge(x, y, side) {
  switch (side) {
    case "n":
      return edgeKey("h", x, y);
    case "s":
      return edgeKey("h", x, y + 1);
    case "w":
      return edgeKey("v", x, y);
    case "e":
      return edgeKey("v", x + 1, y);
    default:
      throw new Error(`Door side must be n, s, e or w, not "${side}".`);
  }
}

/**
 * @param {{rooms: {x:number,y:number,w:number,h:number,group?:string}[], openings?: {x:number,y:number,side:string,type?:string,length?:number}[]}} plan
 * @returns {{walls: {points:number[], type:string}[], counts: Record<string, number>, size: {columns:number, rows:number}}}
 */
export function roomsToWalls({ rooms, openings = [] }) {
  if (!rooms?.length) throw new Error("Give at least one room.");
  const cells = new Map();
  let maxX = 0;
  let maxY = 0;
  rooms.forEach((r, i) => {
    for (const k of ["x", "y", "w", "h"]) {
      if (!Number.isInteger(r[k]) || (k === "w" || k === "h" ? r[k] < 1 : r[k] < 0)) {
        throw new Error(`Room ${i + 1}: ${k} must be a whole number${k === "w" || k === "h" ? " of at least 1" : " of 0 or more"}.`);
      }
    }
    const group = r.group ?? `room-${i}`;
    for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) cells.set(`${x},${y}`, group);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  });

  // A grid line is a wall wherever the squares on its two sides belong to different spaces.
  const edges = new Map();
  const neighbour = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] };
  for (const [key, group] of cells) {
    const [x, y] = key.split(",").map(Number);
    for (const side of SIDES) {
      const [dx, dy] = neighbour[side];
      if (cells.get(`${x + dx},${y + dy}`) !== group) edges.set(sideEdge(x, y, side), { type: "wall", id: "wall" });
    }
  }

  // Doors and windows replace wall edges. "opening" removes the wall (an archway).
  openings.forEach((o, i) => {
    const type = o.type ?? "door";
    if (!["door", "secret-door", "window", "opening"].includes(type)) throw new Error(`Opening ${i + 1}: type must be door, secret-door, window or opening.`);
    const length = o.length ?? 1;
    const along = o.side === "n" || o.side === "s" ? [1, 0] : [0, 1];
    for (let k = 0; k < length; k++) {
      const key = sideEdge(o.x + along[0] * k, o.y + along[1] * k, o.side);
      if (!edges.has(key)) throw new Error(`Opening ${i + 1} at (${o.x + along[0] * k}, ${o.y + along[1] * k}) side ${o.side} is not on a wall.`);
      if (type === "opening") edges.delete(key);
      else edges.set(key, { type, id: `${type}-${i}` });
    }
  });

  // Join straight runs of the same kind into single walls. Each door stays its own wall.
  const runs = new Map();
  for (const [key, e] of edges) {
    const [dir, xs, ys] = key.split(":");
    const x = Number(xs);
    const y = Number(ys);
    const line = dir === "h" ? y : x;
    const pos = dir === "h" ? x : y;
    const runKey = `${dir}|${line}|${e.id}`;
    if (!runs.has(runKey)) runs.set(runKey, { dir, line, type: e.type, positions: [] });
    runs.get(runKey).positions.push(pos);
  }
  const walls = [];
  for (const { dir, line, type, positions } of runs.values()) {
    positions.sort((a, b) => a - b);
    let start = positions[0];
    let prev = start;
    const flush = (end) => walls.push({ points: dir === "h" ? [start, line, end, line] : [line, start, line, end], type });
    for (const p of positions.slice(1)) {
      if (p === prev + 1) {
        prev = p;
        continue;
      }
      flush(prev + 1);
      start = prev = p;
    }
    flush(prev + 1);
  }
  walls.sort((a, b) => a.points[1] - b.points[1] || a.points[0] - b.points[0]);
  const counts = {};
  for (const w of walls) counts[w.type] = (counts[w.type] ?? 0) + 1;
  return { walls, counts, size: { columns: maxX, rows: maxY } };
}

/** Moves every wall by whole squares, for placing a layout somewhere on a bigger map. */
export function offsetWalls(walls, dx = 0, dy = 0) {
  return walls.map((w) => ({ ...w, points: w.points.map((v, i) => v + (i % 2 ? dy : dx)) }));
}
