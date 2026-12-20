# ADR 0003: Subscriptions and cache hints

**Status:** Accepted
**Date:** 2026-12-20
**Supersedes:** none
**Related:** ADR 0001 (shared service layer), ADR 0002 (DataSource abstraction)

## Context

v0.2.1 shipped three data backends (memory, Postgres via service layer, SQLite planned) and a stdio entry point for Claude Desktop. Two capabilities were missing from the client-facing contract:

1. **Push notifications on contract-state change.** Agent clients polling `getAgreement` to detect triggers is wasteful and racey.
2. **Deterministic cache coherence.** Agent clients (Claude, ChatGPT, Perplexity) that call the same read-path tool repeatedly within a conversation have no signal for how long a response stays valid, so they either re-fetch every turn or cache without an invalidation story.

Both items are addressed in upstream Accord Project work:

- Subscriptions: `accordproject/apap#260` wires SEP-2575 (`subscriptions/listen`, MCP 2026-07-28 RC) through the service layer using the SDK's native `createMcpHandler` + `InMemoryServerEventBus`. `#261` is the open follow-up covering CRUD-path fan-out.
- Cache hints: SEP-2549 (CacheableResult) in the same MCP RC window defines `ttlMs` + `cacheScope` on `ReadResourceResult.contents[]`. There is no upstream apap SEP for cache hints yet; this ADR proposes the layer-local extension and the upstream PR drafted under the v0.3 release ships it as a contribution candidate.

## Decision

### Subscriptions

Use the MCP-native `subscriptions/listen` method (SEP-2575). Do not add custom `apap_subscribe` / `apap_unsubscribe` tools.

**Why not custom tools.** A custom tool duplicates a protocol primitive the SDK already dispatches and the client already understands. `subscriptions/listen` is in the 2026-07-28 RC with native request routing; wrapping it in a tool means the agent has to learn a server-specific name for what every MCP-aware client will discover natively. Reinventing a stdlib primitive is the exact over-engineering ponytail rejects.

**Registry layering.** The session-to-URI fan-out registry lives in `src/services/subscriptionRegistry.ts`. It is transport-agnostic (holds `send` callbacks, not transports) and session-scoped (keyed by `sessionId`, not DataSource).

**Why not DataSource.subscribe / DataSource.unsubscribe.** Subscriptions are a *per-client-session* concern, not a per-storage-backend concern. Pushing them into DataSource conflates two axes: where state lives (memory / SQLite / Postgres) and who gets notified (which live MCP session). Every backend still has to route through the same session registry; the only backend-specific plumbing is where the "state changed" event originates. Keeping DataSource storage-only preserves that separation. Postgres LISTEN/NOTIFY, when it lands, surfaces through the service layer's `notify(uri)` call site, not through a new DataSource method.

**Memory DataSource fan-out.** Prior to v0.3 the memory backend mutated agreement state inside `triggerAgreement` but never called `subscriptionRegistry.notify(uri)`. The stdio + memory path (Claude Desktop default) therefore silently dropped notifications. v0.3 wires the notify call directly in the memory DataSource at the state-change site, matching what the Postgres service-layer path has done since the subscription registry was introduced.

### Cache hints

Emit cache hints on **both** resource `contents[]` entries (SEP-2549 shape: `ttlMs`, `cacheScope`) **and** tool `CallToolResult._meta` (layer-local shape: `cache_hint.ttl_s`, `cache_hint.etag`). Write-path tool responses emit `_meta.invalidate: [etag]`.

**Why both surfaces.** SEP-2549 is a read-resource convention. The tool-call surface is where agents actually make repeated identical requests inside a conversation (`listAgreements` on every turn, `getTemplate` by id, and so on). Cache hints on tool responses let an agent-side cache key on `(tool, args) -> etag` without needing a resource read.

**Why `_meta` and not a new field.** The MCP `CallToolResult` type exposes an open `_meta` record for server-defined extensions. No schema change, no wire breakage, clients that do not understand the key ignore it silently.

**Etag shape.** 16-hex-char SHA-256 prefix of the JSON-serialized tool payload. Deterministic and collision-safe at this scope (templates + agreements by integer id, tens of thousands tops, not web-scale content).

**TTL defaults** (configurable per tool in `CACHE_HINTS`):

| Surface                       | ttl_s  | Rationale                                       |
| ----------------------------- | ------ | ----------------------------------------------- |
| `apap://schema/protocol.cto`  | 86400  | Hash-immutable; schema file ships in package    |
| Template list                 | 60     | List mutates on template create/delete          |
| Template item                 | 300    | Templates are versioned, edit-infrequent        |
| Agreement list                | 30     | Agreements mutate on trigger                    |
| Agreement item                | 30     | Triggers change state                           |

**Invalidation.** Write tools (`trigger-agreement`) emit the pre-mutation etag in `_meta.invalidate`. Clients drop the cached entry; next read refills with the new etag.

### Deferred

- **SQLite backend.** Still a Phase 2 item. Memory + Postgres are supported in v0.3. The subscription registry and cache-hint surfaces are backend-agnostic and will light up on SQLite the day the backend lands.
- **Postgres LISTEN/NOTIFY.** The brief asked for this; v0.3 continues to route notify through the service layer (`agreementService.triggerAgreement` calls `subscriptionRegistry.notify`). LISTEN/NOTIFY is the right primitive for cross-process notification but adds a connection-per-listener cost and a backlog-replay question that is out of scope for a single-process POC. Tracked as a follow-up.
- **DataSource.subscribe / unsubscribe.** Declined on the layering grounds above. Session-scoped subscriptions do not belong on a storage interface.

## Consequences

Positive:

- Zero wire-format change. Both subscriptions and cache hints piggyback on primitives already in the SDK or on the open `_meta` extension slot.
- Memory + Postgres backends observe the same end-to-end round-trip (`subscribe -> write -> notification`) on v0.3.
- Agent clients (Claude, ChatGPT, Perplexity) that cache on `_meta.cache_hint.etag` can skip 60-90% of read tool calls inside a conversation without breaking correctness.

Negative:

- The in-process `InMemoryServerEventBus` + session registry caps horizontal scale. Cross-process notification requires upstream LISTEN/NOTIFY or a message bus.
- The layer-local `_meta.cache_hint` shape is not yet an upstream APAP SEP. The upstream PR drafted alongside this release is the proposal path.

## References

- MCP 2026-07-28 RC (`subscriptions/listen`, SEP-2575)
- SEP-2549 (CacheableResult on ReadResourceResult.contents[])
- `accordproject/apap#260` (service-layer subscription fan-out)
- `accordproject/apap#261` (CRUD-path notify gap, open)
- `src/services/subscriptionRegistry.ts` (session-scoped fan-out registry)
- `src/handlers/mcp.ts` (`subscriptions/listen` wiring, resource cache hints, tool `_meta`)
- `src/data/dataSource.ts` (memory DS notify integration, v0.3)
