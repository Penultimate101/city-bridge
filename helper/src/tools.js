// The menu of things Claude can do in Foundry. Each tool checks its inputs, asks the module in the
// GM's browser to do the work, and logs the call to ~/.city-bridge/audit.log.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { allowedFile, audit, FORGE_ADDRESS, imageDimensions, mapsFolders, PORT } from "./config.js";
import { offsetWalls, roomsToWalls } from "./layout.js";
import { parseUvtt, uvttImage, uvttToScene } from "./uvtt.js";

const WORLD_TYPES = ["Actor", "Item", "JournalEntry", "Folder", "RollTable", "Scene", "Cards"];
const PLACEABLES = ["Wall", "AmbientLight", "Note", "Token", "Tile", "Drawing", "AmbientSound", "Region", "MeasuredTemplate"];
const WALL_TYPES = ["wall", "door", "secret-door", "window", "terrain", "invisible", "ethereal"];
const LIST_TYPES = [...WORLD_TYPES, "Macro", "Playlist"];

const sceneRef = z.string().optional().describe("Scene UUID or exact name. Leave out for the scene the GM is looking at.");
const units = z
  .enum(["grid", "pixels", "image"])
  .default("grid")
  .describe("grid: squares from the map's top-left, starting at 0, fractions allowed (default). image: pixels on the map picture. pixels: raw scene pixels including padding.");

const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }] });
const fail = (err) => ({ content: [{ type: "text", text: `Error: ${err?.message ?? err}` }], isError: true });

export function registerTools(server, bridge, { token, tokenFile }) {
  const tool = (name, title, description, schema, handler, { readOnly = false, destructive = false } = {}) => {
    server.registerTool(
      name,
      { title, description, inputSchema: schema, annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false } },
      async (args) => {
        const started = Date.now();
        try {
          const result = await handler(args ?? {});
          audit({ at: new Date().toISOString(), tool: name, args, ok: true, ms: Date.now() - started });
          return result;
        } catch (err) {
          audit({ at: new Date().toISOString(), tool: name, args, ok: false, error: err?.message, ms: Date.now() - started });
          return fail(err);
        }
      },
    );
  };
  const call = (action, params, timeout) => bridge.request(action, params, timeout);
  const callText = async (action, params, timeout) => text(await call(action, params, timeout));

  async function uploadLocal(localPath, subfolder) {
    const file = allowedFile(localPath, "image");
    const buf = readFileSync(file.path);
    const res = await call("files.upload", { fileName: basename(file.path), subfolder, mime: file.mime, base64: buf.toString("base64") }, 300_000);
    return { ...res, dimensions: imageDimensions(buf), bytes: buf.length };
  }

  // ----- status -----

  tool(
    "foundry_status",
    "Bridge status",
    "Check the connection to Foundry and get the world, system, scenes and current batch. Call this first. When Foundry is not connected, it explains what the GM needs to do, including the pairing code to paste into City Bridge's module settings.",
    {},
    async () => {
      const base = {
        connected: bridge.connected,
        sharing: bridge.mode === "peer" ? "This Claude window shares the Foundry connection held by another Claude window. That's normal." : undefined,
        helperPort: PORT,
        mapsFolders: mapsFolders(),
        forgeAddressLock: FORGE_ADDRESS || "any *.forge-vtt.com world (set the Forge address in the extension settings to lock it to one world)",
      };
      if (bridge.listenError) return text({ ...base, problem: bridge.listenError });
      const table = bridge.tableState;
      base.gmPage = table?.pages
        ? { connected: true, discordBot: table.discord }
        : { connected: false, howToConnect: "Optional. On the ICON Companion's GM screen, open Discord channels and paste this pairing code under City Bridge.", pairingCode: token };
      if (!bridge.connected) {
        return text({
          ...base,
          pairingCode: token,
          pairingCodeFile: tokenFile,
          lastRefusal: bridge.lastRejection,
          whatTheGMShouldDo: [
            "Open the world in Chrome or Edge and log in as the GM.",
            "Make sure the City Bridge module is enabled in this world.",
            "In Game Settings > Configure Settings > City Bridge, tick 'Connect to Claude' and paste the pairing code above.",
            "If Chrome asks to let the site access devices on your local network, click Allow.",
          ],
        });
      }
      const world = await call("status");
      return text({ ...base, ...bridge.info, ...world });
    },
    { readOnly: true },
  );

  // ----- documents -----

  tool(
    "list_documents",
    "List documents",
    "List scenes, actors, items, journals, folders, roll tables, macros or playlists in the world, optionally filtered by name or folder. Returns UUIDs to use with other tools.",
    {
      documentName: z.enum(LIST_TYPES),
      search: z.string().optional().describe("Part of the name, any case."),
      folder: z.string().optional().describe("Exact folder name."),
      limit: z.number().int().min(1).max(500).default(100),
    },
    (a) => callText("docs.list", a),
    { readOnly: true },
  );

  tool("get_document", "Read a document", "Read one document in full by UUID (actor, item, journal, scene and so on).", { uuid: z.string() }, (a) => callText("docs.get", a), { readOnly: true });

  tool(
    "get_type_defaults",
    "Document types and defaults",
    "List the types this game system offers for Actor, Item or JournalEntryPage, and the default `system` data for one type. Use before creating actors or items so the data fits the ICON system.",
    { documentName: z.enum(["Actor", "Item", "JournalEntryPage"]), type: z.string().optional() },
    (a) => callText("docs.typeDefaults", a),
    { readOnly: true },
  );

  tool(
    "create_documents",
    "Create documents",
    "Create actors, items, journals (with pages), folders, roll tables, card stacks or scenes from Foundry document data. Everything is tagged with the current batch so it can be undone. Macros can't be made here.",
    {
      documentName: z.enum(WORLD_TYPES),
      data: z.array(z.record(z.string(), z.any())).min(1).max(100).describe("Foundry document data, one object per document. Folders need `type`."),
      folder: z.string().optional().describe("Folder name to put them in; made if missing."),
    },
    (a) => callText("docs.create", a),
  );

  tool(
    "add_to_document",
    "Add pages, items or effects",
    "Add journal pages to a journal, items to an actor, active effects to an actor or item, or results to a roll table.",
    {
      parentUuid: z.string(),
      embeddedName: z.enum(["JournalEntryPage", "Item", "ActiveEffect", "TableResult"]),
      data: z.array(z.record(z.string(), z.any())).min(1).max(100),
    },
    (a) => callText("docs.createEmbedded", a),
  );

  tool(
    "update_documents",
    "Update documents",
    "Change existing documents by UUID with Foundry update data (dotted keys allowed). Works on world actors, items, journals and their pages, folders, roll tables, scenes and scene contents. Changes are not undoable, so read the document first and only change what the GM asked for.",
    { updates: z.array(z.object({ uuid: z.string(), changes: z.record(z.string(), z.any()) })).min(1).max(100) },
    (a) => callText("docs.update", a),
  );

  tool(
    "export_documents",
    "Export documents",
    "Export documents as JSON with compendium keys, ready to save into the the-city-icon content module's src/packs folders. Give UUIDs, or a folder name with its document type.",
    { uuids: z.array(z.string()).optional(), folder: z.string().optional(), documentName: z.enum(WORLD_TYPES).optional() },
    (a) => callText("docs.export", a),
    { readOnly: true },
  );

  // ----- files -----

  tool(
    "upload_map",
    "Upload a map picture",
    "Upload a map picture or video from the GM's maps folder on this computer into Foundry (the Forge Assets Library on Forge), under city-bridge/<subfolder>. Returns the Foundry path to use as a scene background or tile. Only files inside the maps folder can be read. Never upload AI-generated art.",
    {
      localPath: z.string().describe("Path on this computer, absolute or relative to the maps folder."),
      subfolder: z.string().default("maps"),
    },
    async ({ localPath, subfolder }) => text(await uploadLocal(localPath, subfolder)),
  );

  tool(
    "list_foundry_files",
    "Browse Foundry files",
    "List folders and files in Foundry's file storage (the Forge Assets Library on Forge), to find maps the GM already uploaded.",
    { path: z.string().default("") },
    (a) => callText("files.browse", a),
    { readOnly: true },
  );

  // ----- scenes -----

  const sceneSettings = {
    gridSize: z.number().int().min(20).max(1000).optional().describe("Pixels per square on the map picture."),
    gridDistance: z.number().positive().optional().describe("Distance per square. ICON counts squares, so the default is 1."),
    gridUnits: z.string().optional().describe("Unit label, blank for plain squares."),
    offsetX: z.number().optional().describe("Shift the picture sideways in pixels so its drawn grid lines up."),
    offsetY: z.number().optional().describe("Shift the picture up or down in pixels."),
    padding: z.number().min(0).max(0.5).optional(),
    darkness: z.number().min(0).max(1).optional().describe("0 daylight, 1 pitch dark."),
    tokenVision: z.boolean().optional(),
    fogExploration: z.boolean().optional(),
    backgroundColor: z.string().optional(),
    navigation: z.boolean().optional().describe("Show in the scene bar at the top. Off by default."),
  };

  tool(
    "create_scene",
    "Create a scene",
    "Create a scene, usually from a map picture: give `img` (a Foundry path) or `localImage` (a file in the maps folder, uploaded first). The scene is sized to the picture. Set gridSize to the picture's pixels per square. With no picture, give columns and rows for a blank grid. The GM's view switches to it; players are not moved.",
    {
      name: z.string(),
      img: z.string().optional(),
      localImage: z.string().optional(),
      columns: z.number().int().positive().optional(),
      rows: z.number().int().positive().optional(),
      folder: z.string().optional(),
      gridType: z.enum(["square", "none"]).default("square"),
      ...sceneSettings,
    },
    async (a) => {
      let img = a.img;
      let uploaded;
      if (a.localImage) {
        uploaded = await uploadLocal(a.localImage, "maps");
        img = uploaded.path;
      }
      const gridSize = a.gridSize ?? 100;
      const params = { ...a, img, gridSize, gridDistance: a.gridDistance ?? 1, gridUnits: a.gridUnits ?? "" };
      delete params.localImage;
      if (!img && a.columns && a.rows) Object.assign(params, { width: a.columns * gridSize, height: a.rows * gridSize });
      const scene = await call("scene.create", params);
      return text(uploaded ? { ...scene, uploaded: uploaded.path } : scene);
    },
  );

  tool(
    "update_scene",
    "Change scene settings",
    "Change a scene's name, picture, grid size, grid offset, darkness, vision or fog settings.",
    { scene: sceneRef, name: z.string().optional(), img: z.string().optional(), ...sceneSettings },
    ({ scene, ...rest }) => callText("scene.update", { sceneUuid: scene, ...rest }),
  );

  tool(
    "read_scene",
    "Read a scene",
    "Get a scene's size, grid and counts, and optionally its walls, lights, notes, tokens, tiles or drawings with positions in grid squares.",
    {
      scene: sceneRef,
      include: z.array(z.enum(PLACEABLES)).default([]),
      onlyMine: z.boolean().default(false).describe("Only things Claude made."),
      limit: z.number().int().min(1).max(2000).default(500),
    },
    ({ scene, ...rest }) => callText("scene.read", { sceneUuid: scene, ...rest }),
    { readOnly: true },
  );

  tool("view_scene", "Open a scene for the GM", "Switch the GM's view to a scene. Players stay where they are.", { scene: sceneRef }, ({ scene }) => callText("scene.view", { sceneUuid: scene }));

  tool(
    "activate_scene",
    "Show a scene to players",
    "Make a scene active, which moves every player to it. Only do this when the GM asks.",
    { scene: z.string() },
    ({ scene }) => callText("scene.activate", { sceneUuid: scene }),
  );

  tool(
    "screenshot_scene",
    "Look at a scene",
    "Take a picture of a scene as the GM sees it, zoomed to fit, with walls showing by default. Use it to check your walls and lights line up with the map. Grid square (0,0) is the top-left of the picture.",
    {
      scene: sceneRef,
      showWalls: z.boolean().default(true),
      maxSize: z.number().int().min(400).max(2400).default(1600),
      region: z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() }).optional().describe("Zoom to part of the map, in grid squares."),
    },
    async ({ scene, ...rest }) => {
      const shot = await call("scene.screenshot", { sceneUuid: scene, ...rest }, 90_000);
      const { image, mimeType, ...info } = shot;
      return { content: [{ type: "image", data: image, mimeType }, { type: "text", text: JSON.stringify(info) }] };
    },
    { readOnly: true },
  );

  // ----- walls -----

  const wallSchema = z.object({
    points: z.array(z.number()).min(4).describe("x1, y1, x2, y2, ... A polyline: each pair of points becomes a wall."),
    type: z.enum(WALL_TYPES).default("wall"),
    closed: z.boolean().optional().describe("Join the last point back to the first."),
    open: z.boolean().optional().describe("Doors only: start open."),
    locked: z.boolean().optional().describe("Doors only: start locked."),
  });

  tool(
    "add_walls",
    "Add walls",
    "Add walls, doors, secret doors and windows. Each entry is a polyline. Types: wall, door, secret-door, window (blocks movement, not sight), terrain (low walls, hedges), invisible (blocks movement only), ethereal (blocks sight only). Check the result with screenshot_scene.",
    { scene: sceneRef, units, walls: z.array(wallSchema).min(1).max(2000) },
    ({ scene, ...rest }) => callText("walls.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "build_rooms",
    "Walls from rooms",
    "Describe a building as rectangles of grid squares and get its walls, doors and windows. Rooms that share a `group` are one space with no wall between them. Openings sit on one side of a square: n, s, e or w. Use preview first to check counts, then build. originX/originY shift the whole plan on the map.",
    {
      scene: sceneRef,
      rooms: z.array(z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1), h: z.number().int().min(1), group: z.string().optional(), label: z.string().optional() })).min(1).max(200),
      openings: z
        .array(z.object({ x: z.number().int(), y: z.number().int(), side: z.enum(["n", "s", "e", "w"]), type: z.enum(["door", "secret-door", "window", "opening"]).default("door"), length: z.number().int().min(1).default(1) }))
        .default([]),
      originX: z.number().default(0),
      originY: z.number().default(0),
      preview: z.boolean().default(false),
    },
    async ({ scene, rooms, openings, originX, originY, preview }) => {
      const plan = roomsToWalls({ rooms, openings });
      const walls = offsetWalls(plan.walls, originX, originY);
      if (preview) return text({ preview: true, counts: plan.counts, sizeInSquares: plan.size, walls });
      const res = await call("walls.add", { sceneUuid: scene, units: "grid", walls });
      return text({ ...res, counts: plan.counts });
    },
  );

  tool(
    "import_universal_vtt",
    "Import a Universal VTT map",
    "Build a scene from a Universal VTT file (.dd2vtt, .df2vtt, .uvtt) in the maps folder: picture, grid, walls, doors and lights, exactly as the map maker traced them. Makes a new scene, or adds the walls and lights to an existing one. To save Forge storage, give a smaller WebP version of the picture as localImage or img; walls are scaled to it.",
    {
      localPath: z.string(),
      scene: z.string().optional().describe("Existing scene to add walls and lights to, instead of making one."),
      sceneName: z.string().optional(),
      localImage: z.string().optional(),
      img: z.string().optional(),
      folder: z.string().optional(),
      gridDistance: z.number().positive().default(1),
      gridUnits: z.string().default(""),
      includeObjectWalls: z.boolean().default(true).describe("Also walls around furniture and objects the maker marked."),
      walls: z.boolean().default(true),
      lights: z.boolean().default(true),
      darkness: z.number().min(0).max(1).optional(),
    },
    async (a) => {
      const file = allowedFile(a.localPath, "uvtt");
      const data = parseUvtt(readFileSync(file.path, "utf8"));
      const plain = uvttToScene(data, { gridDistance: a.gridDistance, includeObjects: a.includeObjectWalls });
      let sceneUuid = a.scene;
      let img = a.img;
      let created;

      // Work out the picture's real size, so walls can be scaled if it was resized.
      let actual = null;
      if (a.localImage) {
        const up = await uploadLocal(a.localImage, "maps");
        img = up.path;
        actual = up.dimensions;
      } else if (img) {
        actual = await call("image.size", { src: img });
      } else if (sceneUuid) {
        const existing = await call("scene.read", { sceneUuid });
        actual = existing.mapSize;
      } else {
        const embedded = uvttImage(data);
        if (!embedded) throw new Error("This file has no picture inside it. Give localImage or img.");
        const ext = embedded.mime.split("/")[1];
        const name = `${basename(file.path).replace(/\.[^.]+$/, "")}.${ext === "jpeg" ? "jpg" : ext}`;
        const up = await call("files.upload", { fileName: name, subfolder: "maps", mime: embedded.mime, base64: embedded.base64 }, 300_000);
        img = up.path;
        actual = imageDimensions(Buffer.from(embedded.base64.slice(0, 64000), "base64"));
      }
      let scale = 1;
      if (actual?.width) scale = actual.width / plain.imageSize.width;
      const conv = uvttToScene(data, { scale, gridDistance: a.gridDistance, includeObjects: a.includeObjectWalls });

      if (!sceneUuid) {
        created = await call("scene.create", {
          name: a.sceneName ?? basename(file.path).replace(/\.[^.]+$/, ""),
          img,
          gridSize: conv.gridSize,
          gridDistance: a.gridDistance,
          gridUnits: a.gridUnits,
          padding: 0.1,
          darkness: a.darkness,
          folder: a.folder,
        });
        sceneUuid = created.uuid;
      }
      const results = { scene: created?.name ?? sceneUuid, scale: +scale.toFixed(3), gridSize: conv.gridSize, fileCounts: conv.counts };
      if (a.walls && conv.walls.length) results.walls = await call("walls.add", { sceneUuid, units: "image", walls: conv.walls }, 120_000);
      if (a.lights && conv.lights.length) results.lights = await call("lights.add", { sceneUuid, units: "image", lights: conv.lights });
      return text(results);
    },
  );

  // ----- lights, notes, tokens, tiles, drawings -----

  tool(
    "add_lights",
    "Add lights",
    "Add light sources. bright and dim are radii in scene distance units (squares in ICON). Animations include torch, flame, pulse, chroma, wave, fog, sunburst, dome, emanation, hexa, ghost, energy, roiling, hole, vortex, witchwave, rainbowswirl, radialrainbow, fairy, grid, starlight, smokepatch.",
    {
      scene: sceneRef,
      units,
      lights: z
        .array(
          z.object({
            x: z.number(),
            y: z.number(),
            bright: z.number().min(0).optional(),
            dim: z.number().min(0).optional(),
            color: z.string().optional().describe("#rrggbb"),
            alpha: z.number().min(0).max(1).optional().describe("Colour strength."),
            angle: z.number().min(0).max(360).optional().describe("Cone width; 360 for all round."),
            rotation: z.number().optional(),
            animation: z.string().optional(),
            speed: z.number().int().min(0).max(10).optional(),
            intensity: z.number().int().min(0).max(10).optional(),
            onlyWhenDark: z.boolean().optional().describe("Street lamps: on only when the scene is dark."),
            hidden: z.boolean().optional(),
            blockedByWalls: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(500),
    },
    ({ scene, ...rest }) => callText("lights.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "add_notes",
    "Add map notes",
    "Pin map notes, optionally linked to a journal (name or UUID) and page. Notes are visible to the GM; players see them only if they can see the linked journal.",
    {
      scene: sceneRef,
      units,
      notes: z
        .array(
          z.object({
            x: z.number(),
            y: z.number(),
            label: z.string().optional(),
            journal: z.string().optional(),
            page: z.string().optional(),
            icon: z.string().optional().describe("Foundry icon path, such as icons/svg/door-closed.svg."),
            iconSize: z.number().int().min(16).max(256).optional(),
            global: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(200),
    },
    ({ scene, ...rest }) => callText("notes.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "add_tokens",
    "Place tokens",
    "Place tokens for actors (name or UUID). Use hidden for anything the players shouldn't see yet.",
    {
      scene: sceneRef,
      units,
      tokens: z
        .array(
          z.object({
            actor: z.string(),
            x: z.number(),
            y: z.number(),
            hidden: z.boolean().optional(),
            name: z.string().optional(),
            elevation: z.number().optional(),
            disposition: z.enum(["hostile", "neutral", "friendly", "secret"]).optional(),
          }),
        )
        .min(1)
        .max(100),
    },
    ({ scene, ...rest }) => callText("tokens.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "add_tiles",
    "Add tiles",
    "Place pictures on the map (overlays, props, roofs) from Foundry paths. Width and height in the chosen units; leave out to use the picture's own size.",
    {
      scene: sceneRef,
      units,
      tiles: z
        .array(z.object({ img: z.string(), x: z.number(), y: z.number(), width: z.number().optional(), height: z.number().optional(), hidden: z.boolean().optional(), elevation: z.number().optional(), rotation: z.number().optional(), alpha: z.number().min(0).max(1).optional() }))
        .min(1)
        .max(200),
    },
    ({ scene, ...rest }) => callText("tiles.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "add_drawings",
    "Add drawings",
    "Add GM drawings: rectangles, ellipses or polygons with optional labels, for zones and reminders. Hidden from players by default.",
    {
      scene: sceneRef,
      units,
      drawings: z
        .array(
          z.object({
            shape: z.enum(["rectangle", "ellipse", "polygon"]).default("rectangle"),
            x: z.number().optional(),
            y: z.number().optional(),
            width: z.number().optional(),
            height: z.number().optional(),
            points: z.array(z.number()).optional().describe("Polygon only: x1, y1, x2, y2, ..."),
            text: z.string().optional(),
            fillColor: z.string().optional(),
            fillAlpha: z.number().min(0).max(1).optional(),
            strokeColor: z.string().optional(),
            strokeWidth: z.number().optional(),
            textColor: z.string().optional(),
            fontSize: z.number().optional(),
            hidden: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(200),
    },
    ({ scene, ...rest }) => callText("drawings.add", { sceneUuid: scene, ...rest }),
  );

  tool(
    "update_placeables",
    "Move or change scene things",
    "Change walls, lights, notes, tokens, tiles or drawings by id (from read_scene). x and y move it; for walls, points [x1,y1,x2,y2] and wallType reshape it; changes takes any other Foundry fields.",
    {
      scene: sceneRef,
      type: z.enum(PLACEABLES),
      units,
      updates: z
        .array(z.object({ id: z.string(), x: z.number().optional(), y: z.number().optional(), points: z.array(z.number()).length(4).optional(), wallType: z.enum(WALL_TYPES).optional(), changes: z.record(z.string(), z.any()).optional() }))
        .min(1)
        .max(1000),
    },
    ({ scene, ...rest }) => callText("placeables.update", { sceneUuid: scene, ...rest }),
  );

  tool(
    "delete_placeables",
    "Delete scene things Claude made",
    "Delete walls, lights, notes, tokens, tiles or drawings by id. Only removes things Claude made; anything else is refused and reported.",
    { scene: sceneRef, type: z.enum(PLACEABLES), ids: z.array(z.string()).min(1).max(2000) },
    ({ scene, ...rest }) => callText("placeables.delete", { sceneUuid: scene, ...rest }),
    { destructive: true },
  );

  // ----- batches and undo -----

  tool(
    "start_batch",
    "Start a batch",
    "Start a named batch, such as 'Warehouse map'. Everything made afterwards is tagged with it, so it can be undone together. A new batch also starts by itself after 12 hours.",
    { name: z.string() },
    (a) => callText("batch.start", a),
  );

  tool("list_batches", "List batches", "List recent batches and how many things each still has in the world.", {}, () => callText("batch.list"), { readOnly: true });

  tool(
    "undo_batch",
    "Undo a batch",
    "Remove everything Claude made in a batch ('current', a batch name or id, or 'all'), optionally on one scene only. First call without confirm to see what would go, tell the GM, and only call with confirm: true once they agree.",
    { batch: z.string(), scene: z.string().optional(), confirm: z.boolean().default(false) },
    ({ scene, ...rest }) => callText("batch.undo", { sceneUuid: scene, ...rest }),
    { destructive: true },
  );

  // ----- the script switch -----

  tool(
    "run_script",
    "Run a Foundry script",
    "Run JavaScript in the GM's browser with full GM power. Only works while the GM has ticked 'Allow scripts (this session only)'. Use it only for jobs the other tools can't do, tell the GM what it will do before running it, and never delete anything they didn't ask to delete. A `tag(listOfData)` function is available: pass creation data through it so undo_batch can find what you made. Return plain JSON.",
    { code: z.string().min(1).max(20000), reason: z.string().describe("One line on what this does, for the GM's log.") },
    (a) => callText("script.run", { code: a.code }, 120_000),
    { destructive: true },
  );
}
