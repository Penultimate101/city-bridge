#!/usr/bin/env node
// City Bridge helper: an MCP server that Claude (the desktop app or Claude Code) starts on this
// computer. It waits for the City Bridge module in the GM's browser to connect, then passes Claude's
// requests to it. It only listens on 127.0.0.1, so nothing else on the network can reach it.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FoundryBridge } from "./bridge.js";
import { DISCORD_TOKEN, FORGE_ADDRESS, HOST, loadToken, PORT, SYNC_FOLDER, sharedToken } from "./config.js";
import { shareToken } from "./sync.js";
import { registerTools } from "./tools.js";

const VERSION = "0.1.0";

const { token, file: tokenFile } = loadToken();
const discordToken = shareToken(SYNC_FOLDER, DISCORD_TOKEN, sharedToken);
const bridge = new FoundryBridge({ host: HOST, port: PORT, token, forgeAddress: FORGE_ADDRESS, discord: { discordToken, syncFolder: SYNC_FOLDER } });
bridge.start();

const server = new McpServer(
  { name: "city-bridge", version: VERSION },
  {
    instructions: [
      "You are helping a Game Master prepare scenes and content in their Foundry VTT world, which runs the ICON 1.5 system on The Forge.",
      "Start with foundry_status. If Foundry isn't connected, tell the GM exactly what it says to do, including the pairing code.",
      "Map pictures come only from the GM or licensed sources. Never generate, request or upload AI-made art.",
      "Before a build, call start_batch with a short name (such as the map's name) so the GM can undo it as one piece.",
      "Positions are grid squares from the map's top-left corner, starting at 0, unless you choose other units. ICON counts in squares, so grid distance is 1 per square.",
      "For walls, prefer import_universal_vtt when the GM has a .dd2vtt/.uvtt file, then build_rooms for buildings, then add_walls traced from the picture. Check your work with screenshot_scene and fix what doesn't line up.",
      "Don't activate scenes, move players or show things to players unless the GM asks. Hide tokens placed for surprises.",
      "Never delete anything the GM didn't ask you to delete. undo_batch: preview first, confirm only after the GM agrees.",
      "run_script works only while the GM has switched scripts on. Prefer the regular tools; when you do script, say what it will do first and pass created data through tag().",
    ].join("\n"),
  },
);

registerTools(server, bridge, { token, tokenFile });

await server.connect(new StdioServerTransport());
console.error(`[city-bridge] helper ${VERSION} ready on ws://${HOST}:${PORT}. Pairing code file: ${tokenFile}`);

const shutdown = () => {
  bridge.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);
