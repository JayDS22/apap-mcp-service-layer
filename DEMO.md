# apap-mcp — 60 second demo

A sample walkthrough for recording a demo or sharing in a post. Text-only; add screenshots as you record each step.

## 1. Install (0:00 - 0:15)

Open `claude_desktop_config.json` (see [INSTALL.md](./INSTALL.md) for the per-platform path). Add:

```json
{
  "mcpServers": {
    "apap": { "command": "npx", "args": ["-y", "@jayds22/apap-mcp"] }
  }
}
```

Save, then fully quit and relaunch Claude Desktop.

## 2. Confirm the tools loaded (0:15 - 0:25)

Open a new chat. Click the tool-picker (hammer icon) in the input bar. Six APAP tools should be listed:

- `listAgreements`
- `listTemplates`
- `getAgreement`
- `getTemplate`
- `convert-agreement-to-format`
- `trigger-agreement`

## 3. Browse agreements (0:25 - 0:35)

**Prompt:** `List all agreements in APAP.`

Claude calls `listAgreements`. The seeded dataset returns 10 agreements across templates: late delivery clause, copyright license, fixed-rate loan, mutual NDA, SaaS subscription, employment offer, purchase order, residential rental, services agreement, and a hello-world test fixture.

## 4. Drill into one (0:35 - 0:45)

**Prompt:** `Show me the detail of agreement 3.`

Claude calls `getAgreement` with `agreementId: "3"`. Returns the full row including parties, status, template reference, and the domain data for the copyright license.

## 5. Convert and render (0:45 - 0:55)

**Prompt:** `Convert agreement 3 to markdown.`

Claude calls `convert-agreement-to-format` with `format: "markdown"`. Returns a titled markdown block with the agreement status and the structured data as a fenced JSON code block, ready to paste into any markdown-aware tool.

## 6. Trigger agreement logic (0:55 - 1:00)

**Prompt:**
```
Trigger agreement 1 with this payload:
{"$class":"io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest","forceMajeure":false,"agreedDelivery":"2024-01-01T00:00:00Z","deliveredAt":"2024-01-10T00:00:00Z","goodsValue":1000.0}
```

Claude calls `trigger-agreement`. Returns the updated agreement state with `lastTrigger`, `triggeredAt`, and a response envelope. In memory mode the state mutation persists until Claude Desktop restarts.

## Suggested prompts for the voiceover

- "Here's Claude Desktop with no APAP tools."
- "I add seven lines to claude_desktop_config.json and restart."
- "Now I ask Claude: list all agreements in APAP."
- "Each of these ten agreements maps to a real Accord Project template."
- "I can ask Claude to render any of them as markdown or HTML, or to trigger their logic with a payload."
- "All of this runs locally over stdio, no Postgres required."

## Known limits worth calling out

- Memory mode resets on Claude Desktop restart; triggers do not persist across sessions.
- Trigger output is a POC merge of the payload into agreement state. Production APAP wires this through `@accordproject/template-engine` for real logic evaluation.
- SQLite persistent mode is a Phase 2 item.

## New in v0.3: subscriptions and cache hints

### Subscriptions (live state updates)

The server advertises `resources.subscribe = true` and implements MCP `subscriptions/listen` (SEP-2575, 2026-07-28 RC). A client subscribed to `apap://agreements/{id}` receives `notifications/resources/updated` on every state transition.

Run the scripted demo:

```
npx tsx demo/subscriptions.ts
```

Output shows one session subscribing to `apap://agreements/1`, three `trigger-agreement` calls firing from the memory data source, and three matching notifications landing on the subscriber callback. See ADR 0003 for the layering rationale (why MCP-native over a custom `apap_subscribe` tool).

### Cache hints (per-tool TTL + etag)

Read tools emit `_meta.cache_hint: { ttl_s, etag }` on their responses. The write tool emits `_meta.invalidate: [uri]` so caches drop stale entries. Defaults: 300s for `getTemplate`, 60s for `listTemplates`, 30s for `listAgreements`, 10s for `getAgreement`.

Run the scripted demo:

```
npm run build
npx tsx demo/cache-hints.ts
```

Output shows two identical `getTemplate(id=1)` calls producing the same etag (cache hit), a `trigger-agreement` call emitting `invalidate: ['apap://agreements/1', 'apap://agreements']`, and a post-trigger `getAgreement(1)` whose etag has changed.
