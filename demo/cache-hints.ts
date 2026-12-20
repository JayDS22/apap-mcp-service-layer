/**
 * Scripted demo of tool-level cache hints and invalidation.
 *
 *   npm run build     # produce dist/bin/apap-mcp.js
 *   npx tsx demo/cache-hints.ts
 *
 * Drives the server through the MCP SDK's stdio client, which is exactly
 * how Claude Desktop talks to it. Shows:
 *   1. getTemplate(id=1) returns _meta.cache_hint.ttl_s + etag
 *   2. second call returns the same etag (client would serve from cache)
 *   3. trigger-agreement emits _meta.invalidate with the agreement URI
 *   4. getAgreement etag before vs after trigger (expect: different)
 */

import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type MetaResult = {
  _meta?: { cache_hint?: { ttl_s: number; etag: string }; invalidate?: string[] };
  content: Array<{ type: string; text?: string }>;
};

async function main(): Promise<void> {
  const binPath = resolve(process.cwd(), 'dist/bin/apap-mcp.js');
  if (!existsSync(binPath)) {
    console.error(`[demo/cache-hints] build missing at ${binPath}. Run: npm run build`);
    process.exit(1);
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath],
    env: { ...process.env, APAP_DATA_MODE: 'memory' },
  });
  const client = new Client({ name: 'demo-cache-hints', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);

  try {
    console.log('== getTemplate(id=1) first call ==');
    const first = (await client.callTool({ name: 'getTemplate', arguments: { templateId: '1' } })) as MetaResult;
    console.log('  ttl_s:', first._meta?.cache_hint?.ttl_s, ' etag:', first._meta?.cache_hint?.etag);

    console.log('== getTemplate(id=1) second call ==');
    const second = (await client.callTool({ name: 'getTemplate', arguments: { templateId: '1' } })) as MetaResult;
    const hit = first._meta?.cache_hint?.etag === second._meta?.cache_hint?.etag;
    console.log('  etag:', second._meta?.cache_hint?.etag, ' cache hit:', hit);

    console.log('== getAgreement(id=1) pre-trigger ==');
    const pre = (await client.callTool({ name: 'getAgreement', arguments: { agreementId: '1' } })) as MetaResult;
    console.log('  etag:', pre._meta?.cache_hint?.etag);

    console.log('== trigger-agreement(id=1) ==');
    const trig = (await client.callTool({
      name: 'trigger-agreement',
      arguments: {
        agreementId: '1',
        payload: JSON.stringify({
          $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
          forceMajeure: false,
          agreedDelivery: '2026-01-01T00:00:00Z',
          deliveredAt: '2026-01-10T00:00:00Z',
          goodsValue: 1200,
        }),
      },
    })) as MetaResult;
    console.log('  invalidate:', trig._meta?.invalidate);

    console.log('== getAgreement(id=1) post-trigger ==');
    const post = (await client.callTool({ name: 'getAgreement', arguments: { agreementId: '1' } })) as MetaResult;
    const changed = pre._meta?.cache_hint?.etag !== post._meta?.cache_hint?.etag;
    console.log('  etag:', post._meta?.cache_hint?.etag, ' changed:', changed);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('[demo/cache-hints] fatal:', err);
  process.exit(1);
});
