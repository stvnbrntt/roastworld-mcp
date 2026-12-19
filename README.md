# roastworld-mcp: an MCP server for Aillio Bullet roasts on Roast World

Ask your AI agent about your coffee roasts. This is an [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server that gives Claude, Cursor or any other MCP client read-only access to your **Aillio Bullet** roast history on **[Roast World](https://roast.world)**: every roast you've recorded in **RoasTime**, with full curves, green beans, and computed metrics such as phases, development time ratio and RoR crashes and flicks.

> "Compare my last three Kenya roasts aligned at first crack. Which one had the smoothest RoR into drop?"
>
> "Did any roast this year have a steep RoR crash? What did I do with power just before first crack?"
>
> "Which green beans am I running low on?"

It runs on your own computer, uses your own Roast World API token, and talks only to `api.roast.world`. It can't change anything in Roast World.

*An independent community project, not made or endorsed by Aillio.*

## Tools

| Tool | What it returns |
| --- | --- |
| `list_roasts` | Roasts newest first, with first crack, development time, DTR, weight loss and bean. Filter by text and date. |
| `get_roast` | Full analysis of one roast: turning point, yellowing, first crack and drop (time, bean probe and IBTS temps), phase lengths, DTR, RoR at key points, crash and flick detection, weights, and every power, fan and drum change. |
| `get_curve` | The curve as compact CSV at any interval (default 15 s), labelled with events and control changes. |
| `compare_roasts` | 2–8 roasts side by side, plus a temperature and RoR table aligned at charge or at first crack. |
| `list_beans` | Green beans with origin, process and stock. |
| `inspect_roast_payload` | Every raw field Roast World returned for a roast, for debugging. |

## Setup

You need [Node.js](https://nodejs.org) 20 or newer. There's nothing to build: `dist/roastworld-mcp.js` is a single self-contained file.

### 1. Get the code

Clone this repository, or use **Code → Download ZIP** on GitHub and unzip it somewhere permanent, such as your home folder.

### 2. Create a Roast World API token

Go to roast.world → Settings → API Tokens. If you don't see that, turn on feature preview in Settings first.

### 3. Save the token in a `.env` file in the project folder

The server reads the token from there, so it never has to go into your AI app's settings. Each command below asks for the token without showing it on screen.

**Mac (Terminal), from the project folder:**

```
read -s "T?Roast World API token: " && printf 'ROAST_WORLD_API_KEY=%s\n' "$T" > .env && chmod 600 .env && unset T
```

**Windows (PowerShell), from the project folder:**

```
$t = Read-Host "Roast World API token" -AsSecureString; "ROAST_WORLD_API_KEY=$([Net.NetworkCredential]::new('', $t).Password)" | Set-Content -Encoding ascii .env; Remove-Variable t
```

### 4. Check it works

```
node dist/selftest.mjs --live
```

This starts the server and calls every tool against your account, using about 15 read-only requests. Every test should say `ok`.

### 5. Connect your AI app

**Claude Desktop.** In Claude, open Settings → Developer → Edit Config. That opens `claude_desktop_config.json`, which is at `~/Library/Application Support/Claude/` on a Mac and `%APPDATA%\Claude\` on Windows.

The file usually already has Claude's own settings in it. Add `mcpServers` **inside** the outer `{ }` as one more entry, separated from the entry before it by a comma. Don't paste a second `{ ... }` block below it, because that breaks the file.

```json
{
  "...Claude's existing settings stay here...": "...",
  "mcpServers": {
    "roastworld": {
      "command": "node",
      "args": ["/full/path/to/roastworld-mcp/dist/roastworld-mcp.js"]
    }
  }
}
```

- **Mac:** use the full path from `which node` for `command`, such as `/opt/homebrew/bin/node`. Desktop apps often can't find Node by name.
- **Windows:** write the path with forward slashes, such as `"C:/Users/you/roastworld-mcp/dist/roastworld-mcp.js"`.

Fully quit Claude and reopen it. Then ask "list my last 5 roasts".

**Claude Code:**

```
claude mcp add roastworld -- node /full/path/to/roastworld-mcp/dist/roastworld-mcp.js
```

**Cursor, Codex and other MCP clients:** add a local (stdio) server whose command is `node /full/path/to/roastworld-mcp/dist/roastworld-mcp.js`.

If your client can't use the `.env` file, you can pass the token as the environment variable `ROAST_WORLD_API_KEY` in the client's server settings instead. Be aware that this stores it in the client's config file.

## How the numbers are worked out

The roast list endpoint is documented in the [official API reference](https://api.roast.world/api-docs). The per-roast endpoint with curves (`/api/v3/public/roasts/{uid}`) isn't documented, so the server checks what comes back and tells the agent how each number was derived. These behaviours were observed on real Bullet data:

- **Sampling is 2 Hz.** The server cross-checks first-crack time against its sample index, and total time against curve length, and prefers whichever gives a standard rate. Any disagreement is reported in `sampling.warnings`.
- **Control-change times are sample indices, not seconds**, despite the field being called `second`. They're converted. If a value couldn't fit in the curve, it's treated as seconds instead.
- **IBTS starts with a 25 °C placeholder** for about 8 seconds and then climbs from cold, so it has no turning point. Placeholders are blanked, and the turning point comes from the bean probe.
- **RoR** comes from Roast World's own curves (`beanDerivative`, `ibtsDerivative`, in °C/min), so it matches what you see in the app. It's smoothed over 5 s for reported values and 15 s for flick detection, because the raw signal wobbles by about ±1.5 °C/min on its own. If a roast has no RoR curves, the server calculates RoR itself.
- **Yellowing** is used when marked in RoasTime. Otherwise it's estimated where IBTS reaches 160 °C (bean probe 150 °C if there's no IBTS) and labelled as an estimate. Pass `yellowing_c` to `get_roast` to change it.
- **Crash:** RoR falls 40% or more, or drops to 1 °C/min or below, within 60 s after first crack. Severity is mild at 25% or more, moderate at 40% or more and steep at 60% or more. **Flick:** after peak RoR, a rebound of at least 1.5 °C/min above the lowest point since. These are heuristics, and the output always includes the numbers behind them.
- **A roasted weight of 0 means it wasn't logged**, so weight loss shows as empty rather than 100%.

If a number looks wrong for your roaster or RoasTime version, ask your agent to run `inspect_roast_payload` on that roast and open an issue with what it shows.

## Privacy, caching and limits

- Your token stays in `.env` on your computer and is sent only to `api.roast.world`.
- Roast details are cached in `~/.cache/roastworld-mcp/roasts/` and refetched only when a roast's `updatedAt` changes. The roast and bean lists are cached for 10 minutes; pass `refresh: true` to bypass that.
- Roast World enforces daily request limits per token and per user, but doesn't publish the numbers. `compare_roasts` fetches one roast at a time to stay well under them.

Settings, which can go in `.env` or the environment: `ROAST_WORLD_API_KEY` (required), `ROAST_WORLD_BASE_URL`, `ROAST_WORLD_CACHE_DIR`, `ROAST_WORLD_ENV_FILE`.

## Development

```
npm install
npm test            # analysis tests + end-to-end MCP tests against a mock Roast World API
npm run typecheck
npm run build       # rebuilds dist/roastworld-mcp.js and dist/selftest.mjs
npm run selftest    # end-to-end tests against the live API (needs .env)
npm run probe       # saves your raw API responses to probe/ (git-ignored) for inspection
npm run fixtures    # regenerates the synthetic test roasts in test/fixtures/
```

The test fixtures are synthetic. They're generated to match the quirks of real Bullet records, so no one's roast data is in this repository. Please keep it that way in pull requests: use `npm run probe` to look at your own data locally.

Issues and pull requests are welcome, especially reports from other Bullet models and RoasTime versions, and suggestions for better crash and flick thresholds.

## License

[MIT](LICENSE)
