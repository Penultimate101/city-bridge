import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUvtt, uvttColor, uvttImage, uvttToScene } from "../src/uvtt.js";

const sample = {
  format: 0.3,
  resolution: { map_origin: { x: 0, y: 0 }, map_size: { x: 10, y: 8 }, pixels_per_grid: 100 },
  line_of_sight: [[{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 8 }]],
  objects_line_of_sight: [[{ x: 2, y: 2 }, { x: 3, y: 2 }]],
  portals: [{ position: { x: 5, y: 8 }, bounds: [{ x: 4.5, y: 8 }, { x: 5.5, y: 8 }], rotation: 0, closed: true, freestanding: false }],
  lights: [{ position: { x: 3, y: 4 }, range: 6, intensity: 1, color: "ffeccd8b", shadows: true }],
  image: "iVBORw0KGgoAAAANSUhEUgAA" + "A".repeat(200),
};

test("parses and converts walls, doors and lights", () => {
  const data = parseUvtt(JSON.stringify(sample));
  const s = uvttToScene(data, { gridDistance: 1 });
  assert.equal(s.gridSize, 100);
  assert.deepEqual(s.imageSize, { width: 1000, height: 800 });
  assert.equal(s.counts.walls, 2);
  assert.equal(s.counts.doors, 1);
  assert.deepEqual(s.walls[0].points, [0, 0, 1000, 0, 1000, 800]);
  assert.deepEqual(s.walls[2].points, [450, 800, 550, 800]);
  assert.deepEqual(s.lights[0], { x: 300, y: 400, dim: 6, bright: 3, color: "#eccd8b", alpha: 0.5 });
});

test("scales to a resized picture and respects the origin", () => {
  const data = { ...sample, resolution: { ...sample.resolution, map_origin: { x: -1, y: 0 } } };
  const s = uvttToScene(data, { scale: 0.5 });
  assert.equal(s.gridSize, 50);
  assert.deepEqual(s.walls[0].points.slice(0, 2), [50, 0]);
});

test("object walls can be left out", () => {
  const s = uvttToScene(sample, { includeObjects: false });
  assert.equal(s.counts.walls, 1);
});

test("colours and images", () => {
  assert.equal(uvttColor("ff112233"), "#112233");
  assert.equal(uvttColor("#abcdef"), "#abcdef");
  assert.equal(uvttColor(5), null);
  assert.equal(uvttImage(sample).mime, "image/png");
});

test("rejects files that aren't Universal VTT", () => {
  assert.throws(() => parseUvtt("not json"), /isn't JSON/);
  assert.throws(() => parseUvtt("{}"), /no resolution/);
});
