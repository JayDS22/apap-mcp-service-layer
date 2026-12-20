import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMemoryDataSource } from '../../src/data/dataSource.js';
import { subscriptionRegistry } from '../../src/services/subscriptionRegistry.js';
import {
  AgreementNotFoundError,
  TemplateNotFoundError,
  InvalidPayloadError,
} from '../../src/services/errors.js';

// Memory DataSource covers the stdio + Claude Desktop default path. Prior
// to v0.3 these integration lanes were exercised by the stdio-memory suite
// through the full subprocess transport; direct unit coverage keeps the
// contract on the data source itself.

describe('createMemoryDataSource', () => {
  const sessionId = 'sess-memory-test';

  afterEach(() => {
    subscriptionRegistry.clearSession(sessionId);
  });

  it('listAgreements returns the seeded 10 rows and deep-copies', async () => {
    const ds = createMemoryDataSource();
    const first = await ds.listAgreements();
    const second = await ds.listAgreements();
    expect(first).toHaveLength(10);
    // Mutating the returned copy must not leak into the backing store.
    (first[0] as { agreementStatus: string }).agreementStatus = 'MUTATED';
    expect(second[0].agreementStatus).not.toBe('MUTATED');
  });

  it('getAgreementById throws AgreementNotFoundError for unknown id', async () => {
    const ds = createMemoryDataSource();
    await expect(ds.getAgreementById(99999)).rejects.toBeInstanceOf(AgreementNotFoundError);
  });

  it('getTemplateById throws TemplateNotFoundError for unknown id', async () => {
    const ds = createMemoryDataSource();
    await expect(ds.getTemplateById(99999)).rejects.toBeInstanceOf(TemplateNotFoundError);
  });

  it('triggerAgreement rejects non-JSON payload with InvalidPayloadError', async () => {
    const ds = createMemoryDataSource();
    await expect(ds.triggerAgreement(1, 'not json')).rejects.toBeInstanceOf(InvalidPayloadError);
  });

  it('triggerAgreement fires subscriptionRegistry.notify for the agreement URI', async () => {
    const ds = createMemoryDataSource();
    const send = vi.fn();
    subscriptionRegistry.subscribe(sessionId, 'apap://agreements/1', send, 'sub-mem-1');

    const payload = JSON.stringify({ $class: 'org.example.Request', foo: 'bar' });
    const result = await ds.triggerAgreement(1, payload);

    expect(result.agreementId).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const notification = (send as unknown as { mock: { calls: Array<Array<{ params: { uri: string } }>> } }).mock
      .calls[0][0];
    expect(notification.params.uri).toBe('apap://agreements/1');
  });

  it('triggerAgreement does not notify subscribers of a different URI', async () => {
    const ds = createMemoryDataSource();
    const send = vi.fn();
    subscriptionRegistry.subscribe(sessionId, 'apap://agreements/2', send, 'sub-mem-2');

    await ds.triggerAgreement(1, JSON.stringify({ $class: 'org.example.Request' }));
    expect(send).not.toHaveBeenCalled();
  });
});
