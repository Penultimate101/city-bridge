import { test } from "node:test";
import assert from "node:assert/strict";
import { offsetWalls, roomsToWalls } from "../src/layout.js";

test("one room makes four walls", () => {
  const { walls, counts } = roomsToWalls({ rooms: [{ x: 0, y: 0, w: 4, h: 3 }] });
  assert.equal(counts.wall, 4);
  assert.deepEqual(
    walls.map((w) => w.points),
    [
      [0, 0, 4, 0],
      [0, 0, 0, 3],
      [4, 0, 4, 3],
      [0, 3, 4, 3],
    ],
  );
});

test("two rooms side by side share one dividing wall", () => {
  const { walls } = roomsToWalls({ rooms: [{ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 0, w: 2, h: 2 }] });
  const vertical = walls.filter((w) => w.points[0] === w.points[2]).map((w) => w.points[0]).sort();
  assert.deepEqual(vertical, [0, 2, 4]);
  // top and bottom each one straight wall across both rooms
  assert.ok(walls.some((w) => w.points.join() === "0,0,4,0"));
  assert.ok(walls.some((w) => w.points.join() === "0,2,4,2"));
});

test("rooms in one group have no wall between them (L shape)", () => {
  const { walls, counts } = roomsToWalls({ rooms: [{ x: 0, y: 0, w: 2, h: 2, group: "L" }, { x: 2, y: 1, w: 2, h: 1, group: "L" }] });
  assert.equal(counts.wall, 6);
  assert.ok(!walls.some((w) => w.points.join() === "2,1,2,2"));
});

test("a door replaces one square of wall and splits the run", () => {
  const { walls, counts } = roomsToWalls({ rooms: [{ x: 0, y: 0, w: 3, h: 2 }], openings: [{ x: 1, y: 1, side: "s" }] });
  assert.equal(counts.door, 1);
  assert.ok(walls.some((w) => w.type === "door" && w.points.join() === "1,2,2,2"));
  assert.ok(walls.some((w) => w.type === "wall" && w.points.join() === "0,2,1,2"));
  assert.ok(walls.some((w) => w.type === "wall" && w.points.join() === "2,2,3,2"));
});

test("a two-wide window is one wall; an opening removes wall", () => {
  const { walls, counts } = roomsToWalls({
    rooms: [{ x: 0, y: 0, w: 4, h: 2 }],
    openings: [{ x: 1, y: 0, side: "n", type: "window", length: 2 }, { x: 3, y: 1, side: "e", type: "opening" }],
  });
  assert.equal(counts.window, 1);
  assert.ok(walls.some((w) => w.type === "window" && w.points.join() === "1,0,3,0"));
  assert.ok(walls.some((w) => w.points.join() === "4,0,4,1"));
  assert.ok(!walls.some((w) => w.points[0] === 4 && w.points[1] <= 1 && w.points[3] >= 2));
});

test("an opening off any wall is refused", () => {
  assert.throws(() => roomsToWalls({ rooms: [{ x: 0, y: 0, w: 3, h: 3 }], openings: [{ x: 1, y: 1, side: "n" }] }), /not on a wall/);
});

test("bad room sizes are refused", () => {
  assert.throws(() => roomsToWalls({ rooms: [{ x: 0, y: 0, w: 0, h: 3 }] }), /w must be/);
});

test("offset moves the plan", () => {
  assert.deepEqual(offsetWalls([{ points: [0, 0, 1, 0], type: "wall" }], 5, 2)[0].points, [5, 2, 6, 2]);
});
