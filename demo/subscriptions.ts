/**
 * Scripted demo of MCP subscriptions against the memory data source.
 *
 *   npx tsx demo/subscriptions.ts
 *
 * Simulates one client session:
 *   1. subscribe to apap://agreements/1
 *   2. trigger three state transitions (via triggerAgreement)
 *   3. observe each notification land on the subscriber's send callback
 *
 * No subprocess, no transport. The subscription registry is the invariant
 * that transports (stdio, SSE, StreamableHTTP) all route through, so a
 * direct exercise is enough to show the round trip works.
 */

import { createMemoryDataSource } from '../src/data/dataSource.js';
import {
  subscriptionRegistry,
  type NotificationPayload,
} from '../src/services/subscriptionRegistry.js';

const SESSION_ID = 'demo-subscriber';
const AGREEMENT_URI = 'apap://agreements/1';
const SUB_ID = 'demo-subscription-1';

const TRANSITIONS = [
  { label: 'late delivery notice',  payload: { $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest', forceMajeure: false, agreedDelivery: '2026-01-01T00:00:00Z', deliveredAt: '2026-01-14T00:00:00Z', goodsValue: 1500 } },
  { label: 'force-majeure amendment', payload: { $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest', forceMajeure: true,  agreedDelivery: '2026-01-01T00:00:00Z', deliveredAt: '2026-01-21T00:00:00Z', goodsValue: 1500 } },
  { label: 'final close out',        payload: { $class: 'io.clause.latedeliveryandpenalty@0.1.0.Close', reason: 'resolved' } },
];

function stamp(): string {
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const ds = createMemoryDataSource();

  console.log(`[${stamp()}] subscribing session=${SESSION_ID} to ${AGREEMENT_URI}`);

  let seen = 0;
  subscriptionRegistry.subscribe(
    SESSION_ID,
    AGREEMENT_URI,
    (payload: NotificationPayload) => {
      seen += 1;
      console.log(
        `[${stamp()}] notification #${seen}: method=${payload.method} uri=${payload.params.uri} subId=${payload.params.io_modelcontextprotocol_subscriptionId}`,
      );
    },
    SUB_ID,
  );

  for (const [i, { label, payload }] of TRANSITIONS.entries()) {
    console.log(`[${stamp()}] transition ${i + 1}: ${label}`);
    await ds.triggerAgreement(1, JSON.stringify(payload));
    // Fan-out is synchronous; the console.log above lands before the callback
    // on a slow terminal only because flushing orders differ. In practice
    // notify() has already returned.
  }

  console.log(`[${stamp()}] total notifications observed: ${seen}`);
  subscriptionRegistry.clearSession(SESSION_ID);
  console.log(`[${stamp()}] cleared session, exiting`);
}

main().catch((err) => {
  console.error('[demo/subscriptions] fatal:', err);
  process.exit(1);
});
