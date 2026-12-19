# Install apap-mcp in Claude Desktop

A 30-second install that gives Claude Desktop live access to the Accord Project / APAP agreement protocol. Ships with 10 seeded agreements and 10 templates so the tools work immediately with no database setup.

## Prerequisites

- [Claude Desktop](https://claude.ai/download) 0.8 or newer
- Node.js 20 or newer (`node -v`)

## Install (30 seconds)

**1. Open `claude_desktop_config.json`** in a text editor:

| Platform | Path |
|---|---|
| macOS   | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux   | `~/.config/Claude/claude_desktop_config.json` |

If the file does not exist yet, create it.

**2. Add the server block:**

```json
{
  "mcpServers": {
    "apap": {
      "command": "npx",
      "args": ["-y", "@jayds22/apap-mcp"]
    }
  }
}
```

If you already have other MCP servers, add `"apap"` as a sibling key under `mcpServers`.

**3. Restart Claude Desktop.**

**4. Open a new chat.** The APAP tools appear in the tool picker:

- `listAgreements`
- `listTemplates`
- `getAgreement`
- `getTemplate`
- `convert-agreement-to-format`
- `trigger-agreement`

## Example prompts

Paste any of these into Claude Desktop to confirm the tools are wired:

- "List all agreements in APAP."
- "List the Accord Project templates available."
- "Show me the detail of agreement 1."
- "Convert agreement 1 to markdown."
- "Trigger agreement 1 with this payload: `{\"$class\":\"io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest\",\"forceMajeure\":false,\"agreedDelivery\":\"2024-01-01T00:00:00Z\",\"deliveredAt\":\"2024-01-10T00:00:00Z\",\"goodsValue\":1000.0}`"

## Data modes

Set `APAP_DATA_MODE` via the Claude Desktop env block:

```json
{
  "mcpServers": {
    "apap": {
      "command": "npx",
      "args": ["-y", "@jayds22/apap-mcp"],
      "env": { "APAP_DATA_MODE": "memory" }
    }
  }
}
```

| Mode       | Default | Behavior                                                                 |
|------------|---------|--------------------------------------------------------------------------|
| `memory`   | yes     | In-process seeded dataset. Resets every restart. No external deps.       |
| `postgres` |         | Connects to the production APAP Postgres instance. See README.md.        |
| `sqlite`   |         | Planned for Phase 2. Currently falls back to `memory` with a stderr log. |

## Postgres mode (production)

See the main [`README.md`](./README.md) section on Postgres setup for the full `docker-compose` + env flow. In short, set `APAP_DATA_MODE=postgres` and provide `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DATABASE` (or a single `POSTGRES_URL`).

## Troubleshooting

- **Tools don't appear in Claude Desktop.** Fully quit and relaunch (not just close the window). On macOS use Cmd+Q.
- **`npx` can't find the package.** Run `npx -y @jayds22/apap-mcp --version` in a terminal. If that fails, you probably have a stale npm cache; run `npm cache clean --force` and retry.
- **The server crashes on startup.** Check `~/Library/Logs/Claude/mcp-server-apap.log` (macOS) or the equivalent on your platform. The apap-mcp server writes all logs to stderr; Claude Desktop captures them to this log.
- **I want persistent local data.** SQLite mode is Phase 2. Until then, use Postgres mode or accept that memory resets on each restart.

## Uninstall

Remove the `"apap"` block from `claude_desktop_config.json` and restart Claude Desktop. No local files are left behind (memory mode writes nothing to disk).
