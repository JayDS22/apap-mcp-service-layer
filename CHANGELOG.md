# Changelog

All notable changes to `@jayds22/apap-mcp` are documented here. Entries are
newest first. This file was introduced in v0.3.0; v0.2.x history is captured
in the git log and the v0.2.1 npm tag.

## 0.3.0 (2026-12-20)

### Added

- **Subscriptions: end-to-end round trip on the memory backend.** The memory
  DataSource now fires `subscriptionRegistry.notify('apap://agreements/{id}')`
  inside `triggerAgreement`. The Postgres service-layer path already did
  this; the stdio + Claude Desktop lane silently dropped notifications
  before v0.3. A client subscribed via MCP `subscriptions/listen`
  (SEP-2575) now receives `notifications/resources/updated` on every
  state transition, regardless of backend.
- **Tool-level cache hints on `CallToolResult._meta`.** Read tools
  (`listAgreements`, `listTemplates`, `getAgreement`, `getTemplate`) emit
  `_meta.cache_hint: { ttl_s, etag }`. The etag is a 16-hex SHA-256 prefix
  of the JSON payload, deterministic and reusable as a client-side cache
  key. Resource-level hints on `contents[]` (SEP-2549 shape) remain
  unchanged.
- **Write-path invalidation.** `trigger-agreement` emits
  `_meta.invalidate: ['apap://agreements/{id}', 'apap://agreements']` so
  client-side caches drop the per-id and the list entries.
- `docs/adr/0003-subscriptions-and-cache-hints.md` documents the design
  decisions, including why the server uses MCP's native
  `subscriptions/listen` method rather than custom `apap_subscribe` tools,
  and why subscriptions are session-scoped at the registry layer rather
  than extensions of the DataSource interface.
- `demo/subscriptions.ts` and `demo/cache-hints.ts` scripted walkthroughs,
  with corresponding section in `DEMO.md`.

### Changed

- `package.json` repository URL points at the renamed
  `apap-mcp-service-layer` slug (formerly `apap-mcp-poc`).
- 18 new tests (88 to 106 total). Services coverage stays at 98.93%.

### Deferred (tracked in ADR 0003)

- SQLite backend (memory + Postgres remain the shipping modes).
- Postgres `LISTEN/NOTIFY` for cross-process subscription fan-out.
- `DataSource.subscribe` / `DataSource.unsubscribe`: declined on layering
  grounds (subscriptions are per-session, not per-backend).
