# City Bridge

Lets Claude build scenes and content in your Foundry VTT world: scenes from your map pictures, walls, doors, windows, lights, map notes, tokens, journals and actors. Built for a world on The Forge running the ICON 1.5 system, but nothing in it is ICON-only.

It has two parts:

- **The Foundry module** (`module/`). Runs only in the GM's browser tab, and only when you tick "Connect to Claude".
- **The helper** (`helper/`). A small program on your own computer that Claude talks to. You install it in the Claude desktop app with one double-click; it needs nothing else installed.

```
Claude desktop app
      |
Helper on your computer  (listens only to this computer)
      ^
      |  your browser dials out to it
Foundry tab in Chrome or Edge, logged in as GM  (the module runs here)
      |
The Forge  (unchanged)
```

## What keeps it safe

- **Only the GM connects.** Players' browsers never open a connection, even though the module is enabled for the world.
- **Off until you turn it on.** "Connect to Claude" starts unticked in every browser. Untick it on game nights, or disable the module.
- **Pairing code.** The helper only accepts a browser that knows your pairing code. The code is stored only in your browser, never in world settings that players receive.
- **Only your world.** The helper only listens to your own computer, and only accepts Forge worlds (or a Foundry on this computer). Set your world's address in the extension settings to lock it to that one world.
- **Fixed menu.** Claude can only do what's on the tool list below. It cannot delete anything you made; it can only remove things it made itself.
- **Undo.** Everything Claude makes is tagged with a batch, so a whole build can be undone in one go.
- **Maps folder only.** The helper reads files only from the maps folder you choose.
- **Audit log.** Every action is written to `.city-bridge/audit.log` in your home folder.
- **Script switch, off by default.** "Allow scripts (this session only)" lets Claude run any Foundry code with full GM power, for jobs the menu can't do. It switches itself off every time Foundry loads. Every script is kept in full in the audit log and shown in the browser console.

## Setup (once per computer)

1. **Install the module on Forge.** In Forge's Foundry setup screen, go to Add-on Modules, Install Module, and paste this Manifest URL:
   `https://github.com/Penultimate101/city-bridge/releases/latest/download/module.json`
   Then enable **City Bridge** in your world's Manage Modules.
2. **Install the helper.** Download `city-bridge.mcpb` from the [latest release](https://github.com/Penultimate101/city-bridge/releases/latest) and double-click it (or drag it into the Claude desktop app). Choose your maps folder when asked. Optionally paste your world's address, such as `https://yourworld.forge-vtt.com`.
3. **Pair.** In a Claude desktop chat, ask "Check the City Bridge status". Claude will give you a pairing code. In Foundry, go to Game Settings, Configure Settings, City Bridge, tick **Connect to Claude** and paste the code.
4. **Allow the connection.** Chrome or Edge will ask once whether the site may access devices on your local network. Click **Allow**. (Safari and Firefox are untested; use Chrome or Edge for prep.)

Each computer has its own pairing code. Do steps 2 to 4 on your Windows PC and your Mac separately.

## Discord and the GM screen (optional)

The helper can also run your own Discord bot, so the [GM screen](https://penultimate101.github.io/icon-companion/#/gm) can keep your play channels' chat in its session log, put a Roll button on roll prompts, and pick up rolls players make with another dice bot. The bot is only online while the GM screen is open and connected, or a fight is on.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), press New Application. On its **Bot** page, turn on **Message Content Intent**, then press Reset Token and copy the token.
2. In the Claude desktop app, open the City Bridge extension's settings and paste the token under **Discord bot token**. It works like a password, so paste it nowhere else. If you use a sync folder (below), once is enough: leave it empty on your other computer.
3. On the GM screen, open **Discord channels** and paste your pairing code under City Bridge. Ask Claude "Check the City Bridge status" if you need the code.
4. Press **Add the bot to your server** there. Private channels need the bot added to them as well.

The GM screen never receives the bot token. All it can do in Foundry through the helper is start and end a fight (below).

### Fights played from Discord

With the world open in Foundry on the fight's map and City Bridge connected there, open the **Fight** tab on the GM screen and press **Start the fight**. The bot then posts in your channel:

- **Attack** and **Save** buttons, at the start and on each player character's turn. A player picks the ability, the target and any extra boons or curses, and only they see the picking. The ICON system makes the roll in your Foundry, so statuses, height, evasion and relics count as usual.
- the rolls made in Foundry, with a **Roll damage** button after a player's attack from Discord. You apply damage in Foundry.

When a roll needs a choice, such as where an area goes or which combo to use, Foundry asks you and the player is told to wait. Hidden tokens, private rolls, and a foe's defense, armor and HP are never posted. Token names are, so rename or hide a token whose name is a secret. Needs the ICON 1.5 system (`icon-system`, tested with 1.16.15's code). Limit breaks, abilities that aren't attacks, and rolls typed to another dice bot aren't covered: make those in Foundry.

### The same GM screen on two computers

With Dropbox, Google Drive for desktop or a similar program on both computers, make a folder in it just for this, and pick it as **Sync folder** in the City Bridge extension's settings on each. Then restart the Claude desktop app and connect the GM screen. It loads what's in the folder when it connects and saves there as you work.

- The folder holds your webhook links and your bot token in plain text. Keep it private, never share it, and don't use a work account.
- Give it a moment to finish uploading before you switch computers. If both have changes, the GM screen asks which to keep. The one you drop is kept as `icon-gm-screen.backup.json` when it was the one in the folder.
- Each computer still needs its own pairing code.

## Using it

Keep Foundry open in Chrome or Edge, logged in as GM, with "Connect to Claude" ticked. Then ask Claude in the desktop app, for example:

- "Start a batch called Night Market. Make a scene from `night-market.webp` in my maps folder, 140 pixels per square, then look at it and check the grid lines up."
- "Import `warehouse.dd2vtt` as a scene called Warehouse."
- "On the Market scene, build a shop: front room 6 by 4 at column 2, row 3, back room 6 by 3 behind it, door between them and a door to the street on the south side."
- "Add warm street lamps along the road that only switch on when it's dark."
- "Pin a note on the shrine linked to the journal called Shrine."
- "Undo the Night Market batch." (Claude shows what would go and asks first.)

Map pictures must be yours or licensed. Never ask it for AI-generated art.

### How Claude gets walls right

From most to least precise:

1. **Universal VTT files** (`.dd2vtt`, `.df2vtt`, `.uvtt`). Dungeondraft, DungeonFog, Dungeon Alchemist and many map makers export these with walls, doors and lights already traced. Exact. You can give a smaller WebP of the picture to save Forge storage; walls are scaled to it.
2. **Rooms in grid squares.** Good for buildings and interiors.
3. **Traced from the picture**, then checked with a screenshot. Rough: expect to tidy corners.

## Tools

| Tool | What it does |
| --- | --- |
| `foundry_status` | Connection check, world info, pairing code |
| `list_documents`, `get_document`, `get_type_defaults` | Find and read actors, items, journals, scenes |
| `create_documents`, `add_to_document`, `update_documents` | Make and edit actors, items, journals, folders, tables |
| `export_documents` | JSON with compendium keys, for the the-city-icon content module |
| `upload_map`, `list_foundry_files` | Upload pictures from your maps folder; browse what's on Forge |
| `create_scene`, `update_scene`, `read_scene`, `view_scene`, `activate_scene` | Scenes |
| `screenshot_scene` | Lets Claude look at the scene to check its work |
| `add_walls`, `build_rooms`, `import_universal_vtt` | Walls, doors, windows |
| `add_lights`, `add_notes`, `add_tokens`, `add_tiles`, `add_drawings` | Everything else on a map |
| `update_placeables`, `delete_placeables` | Fix or remove things Claude placed |
| `start_batch`, `list_batches`, `undo_batch` | Group and undo builds |
| `run_script` | Any Foundry code, only while scripts are switched on |

## If something's wrong

- **"Foundry is not connected"**: is Foundry open as GM in Chrome or Edge, City Bridge enabled, Connect to Claude ticked, and the pairing code right? Did you click Allow on the local network prompt? If you clicked Block, allow it again from the padlock icon by the address bar.
- **Several Claude windows**: the Chat tab, the Code tab and Claude Code can all use City Bridge at once. The first one holds the connection to Foundry and the others share it. If you see "Port 31433 is held by a City Bridge helper with a different pairing code", an old copy is still running: quit the Claude desktop app fully and reopen it.
- **A build went wrong**: ask Claude to undo the batch.

## For developers

- `helper/`: Node MCP server (`@modelcontextprotocol/sdk`, `ws`, `zod`, versions pinned). `npm ci && npm test` runs the tests, including a fake-Foundry end-to-end test and a smoke test of the module's handlers.
- `module/`: plain ES modules, no build step. Foundry v13 minimum, v14 verified.
- Releases: run the Release workflow in the Actions tab with a version number (or push a tag like `v0.2.0`). It tests, stamps the version, and publishes `module.json`, `city-bridge.zip` and `city-bridge.mcpb`.
- To use the helper from Claude Code instead of the desktop app: `claude mcp add city-bridge -e CITY_BRIDGE_MAPS="/path/to/maps" -- node /path/to/city-bridge/helper/src/index.js` (needs Node 18 or newer and `npm ci` in `helper/`).

Parts of this code follow MIT-licensed work by joemasar and DimitroffVodka. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
