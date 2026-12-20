import express, { Request, Response } from 'express';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as crypto from 'crypto';
import { z } from 'zod';

import type { Database } from '../db/client.js';
import {
  ServiceError,
  subscriptionRegistry,
  isValidResourceUri,
  SubscriptionInvalidUriError,
} from '../services/index.js';
import { createLogger } from '../middleware/logging.js';
import { createPostgresDataSource, type DataSource } from '../data/dataSource.js';

const logger = createLogger('mcp-handler');

// Forward-looking cache hints for MCP ReadResourceResult.contents[], mirroring
// SEP-2549 (CacheableResult) from the MCP 2026-07-28 RC. Defaults chosen by
// mutability: lists volatile + per-client (private), single templates
// hash-immutable (public, 5min), single agreements short-lived because rows
// mutate on trigger, bundled schema resource 24h public.
type CacheScope = 'public' | 'private';
interface CacheHint { ttlMs: number; cacheScope: CacheScope }
const CACHE_SCHEMA: CacheHint = { ttlMs: 86_400_000, cacheScope: 'public' };
const CACHE_TEMPLATE_LIST: CacheHint = { ttlMs: 60_000, cacheScope: 'private' };
const CACHE_TEMPLATE_ITEM: CacheHint = { ttlMs: 300_000, cacheScope: 'public' };
const CACHE_AGREEMENT_LIST: CacheHint = { ttlMs: 30_000, cacheScope: 'private' };
const CACHE_AGREEMENT_ITEM: CacheHint = { ttlMs: 30_000, cacheScope: 'private' };

export const CACHE_HINTS = {
  schema: CACHE_SCHEMA,
  templateList: CACHE_TEMPLATE_LIST,
  templateItem: CACHE_TEMPLATE_ITEM,
  agreementList: CACHE_AGREEMENT_LIST,
  agreementItem: CACHE_AGREEMENT_ITEM,
} as const;

/**
 * Tool-level cache hints emitted on CallToolResult._meta.cache_hint.
 *
 * SEP-2549 defines cache hints on resource contents[]; the tool-call surface
 * is a separate but equally hot repeat-read surface for agent clients. We
 * expose `ttl_s` (seconds, matches the brief's spec and is easier for agents
 * than ms) and an `etag` computed deterministically from the payload. Write
 * tools emit `_meta.invalidate: [uri]` so subscribers drop stale entries.
 *
 * TTLs are shorter than the resource-level defaults because tool responses
 * carry the summary shape (list of agreement summaries, not the full row);
 * the summary mutates more frequently in practice.
 */
export const TOOL_CACHE_HINTS = {
  listTemplates: { ttl_s: 60 },
  getTemplate: { ttl_s: 300 },
  listAgreements: { ttl_s: 30 },
  getAgreement: { ttl_s: 10 },
} as const;

/**
 * 16-hex-char SHA-256 prefix of the JSON-serialized payload. Deterministic;
 * collision-safe at the scale this server handles (tens of thousands of
 * agreements, not web-scale content).
 */
export function computeEtag(payload: unknown): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// Concerto-typed-context hint exposed via MCP InitializeResult.instructions.
// Tells the model that response payloads are Concerto-serialized objects so it
// can interpret `$class` discriminators directly, per accordproject/apap#185.
export const SERVER_INSTRUCTIONS = [
  'Responses from this server are Concerto-serialized objects from the Accord',
  'Project Agreement Protocol (APAP). Each resource carries a `$class`',
  'discriminator (e.g. "org.accordproject.protocol@1.0.0.Template") identifying',
  'its type and inheritance. The canonical Concerto model is available at',
  '`apap://schema/protocol.cto` and can be read for type definitions.',
].join(' ');

// Cache the .cto bytes; read once on first request. Resolved relative to this
// file so it works in both `tsx watch src/` (dev) and `node dist/` (prod).
let cachedProtocolCto: string | null = null;
export function loadProtocolCto(): string {
  if (cachedProtocolCto === null) {
    const url = new URL('../../model/protocol.cto', import.meta.url);
    cachedProtocolCto = readFileSync(fileURLToPath(url), 'utf-8');
  }
  return cachedProtocolCto;
}

// Test-only escape hatch: vitest re-imports modules across suites but keeps
// module-level state within a single run. Without a way to drop the cached
// bytes, a "reads from disk" assertion in one suite can silently be served
// from a warm cache populated by another suite.
export function _resetProtocolCtoCache(): void {
  cachedProtocolCto = null;
}

// Session-to-transport maps. StreamableHTTP needs this so follow-up
// requests get routed to the transport that handled initialization.
const transports: Record<string, StreamableHTTPServerTransport> = {};
const sseTransports: Record<string, SSEServerTransport> = {};

/**
 * Build the McpServer with all tool and resource registrations.
 *
 * This is where the refactor lives: every handler calls the shared service
 * layer directly instead of looping back through makeApiRequest -> fetch ->
 * Express -> handler -> DB. The internal HTTP round-trip is gone.
 */
export function createMcpServer(ds: DataSource, getSessionId: () => string): McpServer {
  const server = new McpServer(
    { name: 'apap-mcp-server', version: '1.0.0' },
    {
      capabilities: { logging: {}, resources: { subscribe: true } },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // -- subscriptions/listen (SEP-2575 preview) --
  //
  // The 2026-07-28 RC formalises `subscriptions/listen` as a single
  // long-lived POST-response stream with opt-in types tagged by
  // io.modelcontextprotocol/subscriptionId. Today's SDK does not natively
  // route that method, so we register it as a custom request handler via
  // the underlying Server and dispatch via `sendResourceUpdated`, which
  // matches the wire shape the SDK already produces.
  //
  // When the RC lands and the SDK exposes native subscription plumbing,
  // this handler can be replaced with the SDK primitive; the registry and
  // service-side notify() calls do not change.
  const SubscribeRequestSchema = z.object({
    method: z.literal('subscriptions/listen'),
    params: z.object({
      uris: z.array(z.string()).min(1),
    }),
  });

  server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const sessionId = getSessionId();
    const subscriptionId = crypto.randomUUID();

    for (const uri of request.params.uris) {
      if (!isValidResourceUri(uri)) {
        throw new SubscriptionInvalidUriError(uri);
      }
    }

    for (const uri of request.params.uris) {
      subscriptionRegistry.subscribe(
        sessionId,
        uri,
        (payload) => {
          // Fire-and-forget: broken transports must not cascade back to the
          // DB write path that invoked notify(). sendResourceUpdated returns
          // a Promise; unhandled rejection would surface at the notify() call
          // site otherwise.
          server.server.sendResourceUpdated({ uri: payload.params.uri }).catch((err) => {
            logger.warn(
              { err, sessionId, uri: payload.params.uri },
              'sendResourceUpdated failed',
            );
          });
        },
        subscriptionId,
      );
    }

    logger.info(
      { sessionId, subscriptionId, uris: request.params.uris },
      'subscriptions/listen registered',
    );

    return { subscriptionId };
  });

  // -- Resources --

  // Concerto protocol model. Clients (and LLMs) can read this to resolve
  // `$class` strings to type definitions without hitting upstream codegen.
  server.resource(
    'protocol-schema',
    'apap://schema/protocol.cto',
    async (uri: URL) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: 'text/x-concerto',
          text: loadProtocolCto(),
          ...CACHE_SCHEMA,
        },
      ] as unknown as Array<{ uri: string; mimeType: string; text: string }>,
    }),
  );

  // List all templates
  server.resource('templates', 'apap://templates', async (uri: URL) => {
    const templates = await ds.listTemplates();
    return {
      contents: templates.map((t) => ({
        uri: `apap://templates/${t.id}`,
        mimeType: 'application/json' as const,
        text: JSON.stringify(t),
        ...CACHE_TEMPLATE_LIST,
      })) as unknown as Array<{ uri: string; mimeType: string; text: string }>,
    };
  });

  // List all agreements
  server.resource('agreements', 'apap://agreements', async (uri: URL) => {
    const agreements = await ds.listAgreements();
    return {
      contents: agreements.map((a) => ({
        uri: `apap://agreements/${a.id}`,
        mimeType: 'application/json' as const,
        text: JSON.stringify({ ...a.data as object, $identifier: a.id }, null, 2),
        ...CACHE_AGREEMENT_LIST,
      })) as unknown as Array<{ uri: string; mimeType: string; text: string }>,
    };
  });

  // Parameterized agreement resource
  server.resource(
    'agreement',
    new ResourceTemplate('apap://agreements/{agreementId}', {
      list: async () => {
        const agreements = await ds.listAgreements();
        return {
          resources: agreements.map((a) => ({
            name: `agreement-${a.id}`,
            uri: `apap://agreements/${a.id}`,
          })),
        };
      },
    }),
    async (uri: URL, variables: Record<string, string | string[]>) => {
      const rawId = Array.isArray(variables.agreementId) ? variables.agreementId[0] : variables.agreementId;
      const id = parseInt(rawId, 10);
      const agreement = await ds.getAgreementById(id);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'application/json' as const,
            text: JSON.stringify(agreement),
            ...CACHE_AGREEMENT_ITEM,
          },
        ] as unknown as Array<{ uri: string; mimeType: string; text: string }>,
      };
    },
  );

  // Parameterized template resource
  server.resource(
    'template',
    new ResourceTemplate('apap://templates/{templateId}', {
      list: async () => {
        const templates = await ds.listTemplates();
        return {
          resources: templates.map((t) => ({
            name: `template-${t.id}`,
            uri: `apap://templates/${t.id}`,
          })),
        };
      },
    }),
    async (uri: URL, variables: Record<string, string | string[]>) => {
      const rawId = Array.isArray(variables.templateId) ? variables.templateId[0] : variables.templateId;
      const id = parseInt(rawId, 10);
      const template = await ds.getTemplateById(id);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'application/json' as const,
            text: JSON.stringify(template),
            ...CACHE_TEMPLATE_ITEM,
          },
        ] as unknown as Array<{ uri: string; mimeType: string; text: string }>,
      };
    },
  );

  // -- Tools --

  server.tool(
    'listAgreements',
    'List all agreements in the connected APAP instance. Returns an array of agreement summaries (id, uri, status, parties).',
    {},
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const agreements = await ds.listAgreements();
        const summaries = agreements.map((a) => ({
          id: a.id,
          uri: a.uri,
          agreementStatus: a.agreementStatus,
          template: a.template,
          agreementParties: a.agreementParties,
        }));
        const text = JSON.stringify(summaries);
        logger.info({ tool: 'listAgreements', count: summaries.length, durationMs: Date.now() - start }, 'Tool executed');
        return {
          content: [{ type: 'text', text }],
          _meta: { cache_hint: { ttl_s: TOOL_CACHE_HINTS.listAgreements.ttl_s, etag: computeEtag(text) } },
        };
      } catch (err) {
        return handleToolError(err, 'listAgreements');
      }
    },
  );

  server.tool(
    'listTemplates',
    'List all Accord Project templates available. Returns an array of template summaries (id, uri, displayName, version, description).',
    {},
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const templates = await ds.listTemplates();
        const summaries = templates.map((t) => ({
          id: t.id,
          uri: t.uri,
          displayName: t.displayName,
          version: t.version,
          description: t.description,
          keywords: t.keywords,
        }));
        const text = JSON.stringify(summaries);
        logger.info({ tool: 'listTemplates', count: summaries.length, durationMs: Date.now() - start }, 'Tool executed');
        return {
          content: [{ type: 'text', text }],
          _meta: { cache_hint: { ttl_s: TOOL_CACHE_HINTS.listTemplates.ttl_s, etag: computeEtag(text) } },
        };
      } catch (err) {
        return handleToolError(err, 'listTemplates');
      }
    },
  );

  // Convert agreement to HTML or Markdown
  server.tool(
    'convert-agreement-to-format',
    'Converts an existing agreement to an output format',
    { agreementId: z.string(), format: z.enum(['html', 'markdown']) },
    async ({ agreementId, format }): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const id = parseInt(agreementId, 10);
        const text = await ds.convertAgreement(id, format);
        logger.info({ tool: 'convert-agreement-to-format', agreementId, format, durationMs: Date.now() - start }, 'Tool executed');
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return handleToolError(err, 'convert-agreement-to-format');
      }
    },
  );

  // Trigger agreement logic
  server.tool(
    'trigger-agreement',
    `Sends JSON data (as a string) to an existing agreement, evaluating the logic of the agreement against the input data.
The schema for the JSON object must be one of the transaction types which extend 'Request' defined in the model for the agreement's template.
Refer to the agreement's template model to determine which fields are required or optional.`,
    { agreementId: z.string(), payload: z.string() },
    async ({ agreementId, payload }): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const id = parseInt(agreementId, 10);
        const result = await ds.triggerAgreement(id, payload);
        logger.info({ tool: 'trigger-agreement', agreementId, durationMs: Date.now() - start }, 'Tool executed');
        // Write-path invalidation. The agreement resource URI changed state;
        // any client caching the per-id getAgreement response or the
        // agreement list should drop those entries. List URI is included so
        // summary caches drop too.
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          _meta: { invalidate: [`apap://agreements/${id}`, 'apap://agreements'] },
        };
      } catch (err) {
        return handleToolError(err, 'trigger-agreement');
      }
    },
  );

  // Get template by ID
  server.tool(
    'getTemplate',
    'Retrieve a template by ID',
    { templateId: z.string() },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ templateId }): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const id = parseInt(templateId, 10);
        const template = await ds.getTemplateById(id);
        const text = JSON.stringify(template);
        logger.info({ tool: 'getTemplate', templateId, durationMs: Date.now() - start }, 'Tool executed');
        return {
          content: [{ type: 'text', text }],
          _meta: { cache_hint: { ttl_s: TOOL_CACHE_HINTS.getTemplate.ttl_s, etag: computeEtag(text) } },
        };
      } catch (err) {
        return handleToolError(err, 'getTemplate');
      }
    },
  );

  // Get agreement by ID
  server.tool(
    'getAgreement',
    'Retrieve an agreement by ID',
    { agreementId: z.string() },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ agreementId }): Promise<CallToolResult> => {
      const start = Date.now();
      try {
        const id = parseInt(agreementId, 10);
        const agreement = await ds.getAgreementById(id);
        const text = JSON.stringify(agreement);
        logger.info({ tool: 'getAgreement', agreementId, durationMs: Date.now() - start }, 'Tool executed');
        return {
          content: [{ type: 'text', text }],
          _meta: { cache_hint: { ttl_s: TOOL_CACHE_HINTS.getAgreement.ttl_s, etag: computeEtag(text) } },
        };
      } catch (err) {
        return handleToolError(err, 'getAgreement');
      }
    },
  );

  return server;
}

/** ServiceErrors get structured responses. Everything else is a 500 with a generic message. */
function handleToolError(err: unknown, toolName: string): CallToolResult {
  if (err instanceof ServiceError) {
    logger.warn({ tool: toolName, errorCode: err.code, statusCode: err.statusCode }, err.message);
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(err.toJSON()) }],
    };
  }

  // Unexpected error - log the full stack, return a generic message to the client
  logger.error({ tool: toolName, err }, 'Unexpected tool error');
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } }) }],
  };
}

/**
 * Mount MCP transport endpoints on an Express router.
 * Supports SSE (legacy, 2024-11-05) and StreamableHTTP (current, 2025-03-26).
 */
export function mountMcpRoutes(router: express.Router, db: Database): void {
  // -- StreamableHTTP transport --

  router.post('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let transport: StreamableHTTPServerTransport;

    try {
      if (sessionId && transports[sessionId]) {
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        // New session
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            logger.info({ sessionId: sid }, 'StreamableHTTP session initialized');
            transports[sid] = transport;
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && transports[sid]) {
            logger.info({ sessionId: sid }, 'StreamableHTTP session closed');
            delete transports[sid];
            subscriptionRegistry.clearSession(sid);
          }
        };

        // sessionId isn't known until onsessioninitialized fires. Pass a
        // getter that reads transport.sessionId at request time (which is
        // always after init for any real client request).
        const server = createMcpServer(createPostgresDataSource(db), () => transport.sessionId ?? 'uninitialized');
        await server.connect(transport);
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error({ err }, 'Error handling MCP StreamableHTTP request');
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  router.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID' },
        id: null,
      });
      return;
    }
    // SSE stream for server-to-client notifications
    await transports[sessionId].handleRequest(req, res);
  });

  router.delete('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID' },
        id: null,
      });
      return;
    }
    await transports[sessionId].handleRequest(req, res);
  });

  // -- SSE transport (legacy, deprecated) --

  router.get('/sse', async (req: Request, res: Response) => {
    try {
      const transport = new SSEServerTransport('/messages', res);
      const sessionId = transport.sessionId;
      sseTransports[sessionId] = transport;

      logger.info({ sessionId }, 'SSE session started');

      transport.onclose = () => {
        logger.info({ sessionId }, 'SSE session closed');
        delete sseTransports[sessionId];
        subscriptionRegistry.clearSession(sessionId);
      };

      const server = createMcpServer(createPostgresDataSource(db), () => sessionId);
      await server.connect(transport);
    } catch (err) {
      logger.error({ err }, 'Error setting up SSE transport');
      if (!res.headersSent) {
        res.status(500).end();
      }
    }
  });

  router.post('/messages', async (req: Request, res: Response) => {
    const sessionId = req.query.sessionId as string;
    if (!sessionId || !sseTransports[sessionId]) {
      res.status(400).json({ error: 'Invalid or missing session ID' });
      return;
    }
    await sseTransports[sessionId].handlePostMessage(req, res, req.body);
  });
}
