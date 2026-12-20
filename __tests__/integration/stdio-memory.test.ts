/**
 * End-to-end test of the stdio entry point against the in-memory data source.
 * Spawns `node dist/bin/apap-mcp.js` as a subprocess and talks to it via the
 * MCP SDK's StdioClientTransport. This is the exact flow Claude Desktop uses.
 *
 * Requires `npm run build` to have produced dist/bin/apap-mcp.js.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BIN_PATH = resolve(process.cwd(), 'dist/bin/apap-mcp.js');

const EXPECTED_TOOLS = [
  'listAgreements',
  'listTemplates',
  'convert-agreement-to-format',
  'trigger-agreement',
  'getTemplate',
  'getAgreement',
].sort();

type OpenClient = {
  client: Client;
  close: () => Promise<void>;
};

async function openClient(): Promise<OpenClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN_PATH],
    env: { ...process.env, APAP_DATA_MODE: 'memory' },
  });
  const client = new Client({ name: 'stdio-memory-test', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      try {
        await client.close();
      } catch {
        // transport may already be gone
      }
    },
  };
}

function extractText(result: { content: Array<{ type: string; text?: string }> }): string {
  const textPart = result.content.find((c) => c.type === 'text');
  if (!textPart || typeof textPart.text !== 'string') {
    throw new Error('expected a text content block in tool result');
  }
  return textPart.text;
}

describe('stdio entry point against memory data source', () => {
  beforeAll(() => {
    if (!existsSync(BIN_PATH)) {
      throw new Error(`build output missing at ${BIN_PATH}. Run \`npm run build\` first.`);
    }
  });

  let session: OpenClient | null = null;
  afterEach(async () => {
    if (session) {
      await session.close();
      session = null;
    }
  });

  it('lists the expected 6 tools', async () => {
    session = await openClient();
    const listed = await session.client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual(EXPECTED_TOOLS);
  });

  it('listAgreements returns the 10 seeded agreements', async () => {
    session = await openClient();
    const result = await session.client.callTool({ name: 'listAgreements', arguments: {} });
    const parsed = JSON.parse(extractText(result as { content: Array<{ type: string; text?: string }> }));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(10);
    expect(parsed[0]).toHaveProperty('id');
    expect(parsed[0]).toHaveProperty('agreementStatus');
  });

  it('listTemplates returns the 10 seeded templates', async () => {
    session = await openClient();
    const result = await session.client.callTool({ name: 'listTemplates', arguments: {} });
    const parsed = JSON.parse(extractText(result as { content: Array<{ type: string; text?: string }> }));
    expect(parsed).toHaveLength(10);
    expect(parsed[0]).toHaveProperty('displayName');
  });

  it('getAgreement returns a single agreement by id', async () => {
    session = await openClient();
    const result = await session.client.callTool({
      name: 'getAgreement',
      arguments: { agreementId: '1' },
    });
    const parsed = JSON.parse(extractText(result as { content: Array<{ type: string; text?: string }> }));
    expect(parsed.id).toBe(1);
    expect(parsed.agreementStatus).toBe('DRAFT');
  });

  it('getTemplate returns a single template by id', async () => {
    session = await openClient();
    const result = await session.client.callTool({
      name: 'getTemplate',
      arguments: { templateId: '2' },
    });
    const parsed = JSON.parse(extractText(result as { content: Array<{ type: string; text?: string }> }));
    expect(parsed.id).toBe(2);
    expect(parsed.displayName).toBe('Hello World');
  });

  it('convert-agreement-to-format emits markdown for agreement 1', async () => {
    session = await openClient();
    const result = await session.client.callTool({
      name: 'convert-agreement-to-format',
      arguments: { agreementId: '1', format: 'markdown' },
    });
    const text = extractText(result as { content: Array<{ type: string; text?: string }> });
    expect(text).toContain('# ');
    expect(text).toContain('Status');
    expect(text).toContain('```json');
  });

  it('trigger-agreement merges payload into state and returns a response envelope', async () => {
    session = await openClient();
    const payload = JSON.stringify({
      $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
      forceMajeure: false,
      agreedDelivery: '2024-01-01T00:00:00Z',
      deliveredAt: '2024-01-10T00:00:00Z',
      goodsValue: 1000.0,
    });
    const result = await session.client.callTool({
      name: 'trigger-agreement',
      arguments: { agreementId: '1', payload },
    });
    const parsed = JSON.parse(extractText(result as { content: Array<{ type: string; text?: string }> }));
    expect(parsed.agreementId).toBe(1);
    expect(parsed.response.processed).toBe(true);
    expect(parsed.state.lastTrigger).toBeDefined();
  });

  it('returns a structured error when an agreement id is unknown', async () => {
    session = await openClient();
    const result = (await session.client.callTool({
      name: 'getAgreement',
      arguments: { agreementId: '999' },
    })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(extractText(result));
    expect(parsed.error.code).toBe('AGREEMENT_NOT_FOUND');
  });

  it('listAgreements emits _meta.cache_hint with ttl_s and a 16-hex etag', async () => {
    session = await openClient();
    const result = (await session.client.callTool({ name: 'listAgreements', arguments: {} })) as {
      _meta?: { cache_hint?: { ttl_s?: number; etag?: string } };
      content: Array<{ type: string; text?: string }>;
    };
    expect(result._meta?.cache_hint?.ttl_s).toBeGreaterThan(0);
    expect(result._meta?.cache_hint?.etag).toMatch(/^[0-9a-f]{16}$/);
  });

  it('getTemplate emits a longer ttl_s than listAgreements (templates are stabler)', async () => {
    session = await openClient();
    const list = (await session.client.callTool({ name: 'listAgreements', arguments: {} })) as {
      _meta?: { cache_hint?: { ttl_s: number } };
    };
    const getT = (await session.client.callTool({
      name: 'getTemplate',
      arguments: { templateId: '1' },
    })) as { _meta?: { cache_hint?: { ttl_s: number } } };
    expect(getT._meta?.cache_hint?.ttl_s ?? 0).toBeGreaterThan(list._meta?.cache_hint?.ttl_s ?? 0);
  });

  it('identical getAgreement calls produce the same etag (cache is reusable)', async () => {
    session = await openClient();
    const a = (await session.client.callTool({
      name: 'getAgreement',
      arguments: { agreementId: '1' },
    })) as { _meta?: { cache_hint?: { etag?: string } } };
    const b = (await session.client.callTool({
      name: 'getAgreement',
      arguments: { agreementId: '1' },
    })) as { _meta?: { cache_hint?: { etag?: string } } };
    expect(a._meta?.cache_hint?.etag).toBeDefined();
    expect(a._meta?.cache_hint?.etag).toBe(b._meta?.cache_hint?.etag);
  });

  it('trigger-agreement emits _meta.invalidate for the agreement URI and the list', async () => {
    session = await openClient();
    const payload = JSON.stringify({
      $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
      forceMajeure: false,
      agreedDelivery: '2024-01-01T00:00:00Z',
      deliveredAt: '2024-01-10T00:00:00Z',
      goodsValue: 1000.0,
    });
    const result = (await session.client.callTool({
      name: 'trigger-agreement',
      arguments: { agreementId: '1', payload },
    })) as { _meta?: { invalidate?: string[] } };
    expect(result._meta?.invalidate).toContain('apap://agreements/1');
    expect(result._meta?.invalidate).toContain('apap://agreements');
  });
});
