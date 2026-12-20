import { describe, it, expect } from 'vitest';
import {
  CACHE_HINTS,
  TOOL_CACHE_HINTS,
  computeEtag,
} from '../../src/handlers/mcp.js';

// Unit coverage for the v0.3 cache-hint primitives. Integration flow
// (round trip through the MCP handler) lives in the stdio-memory suite.

describe('computeEtag', () => {
  it('returns a 16-hex-char string for any payload', () => {
    const tag = computeEtag({ id: 1 });
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
  });

  it('is deterministic for identical object input', () => {
    const a = computeEtag({ id: 1, name: 'x' });
    const b = computeEtag({ id: 1, name: 'x' });
    expect(a).toBe(b);
  });

  it('differs for different payloads', () => {
    expect(computeEtag({ id: 1 })).not.toBe(computeEtag({ id: 2 }));
  });

  it('accepts a pre-serialized string and matches the object form', () => {
    const obj = { id: 7, status: 'DRAFT' };
    const text = JSON.stringify(obj);
    expect(computeEtag(text)).toBe(computeEtag(obj));
  });
});

describe('TOOL_CACHE_HINTS', () => {
  it('exposes ttl_s on every read-path tool', () => {
    expect(TOOL_CACHE_HINTS.listTemplates.ttl_s).toBeGreaterThan(0);
    expect(TOOL_CACHE_HINTS.getTemplate.ttl_s).toBeGreaterThan(0);
    expect(TOOL_CACHE_HINTS.listAgreements.ttl_s).toBeGreaterThan(0);
    expect(TOOL_CACHE_HINTS.getAgreement.ttl_s).toBeGreaterThan(0);
  });

  it('sets list TTLs shorter than or equal to single-item TTLs by resource mutability', () => {
    // Agreement list mutates on every trigger; getAgreement is already short.
    // Templates mutate rarely; getTemplate TTL is the longer one.
    expect(TOOL_CACHE_HINTS.getTemplate.ttl_s).toBeGreaterThanOrEqual(
      TOOL_CACHE_HINTS.listTemplates.ttl_s,
    );
  });
});

describe('CACHE_HINTS resource table', () => {
  it('schema resource is public and long-lived', () => {
    expect(CACHE_HINTS.schema.cacheScope).toBe('public');
    expect(CACHE_HINTS.schema.ttlMs).toBeGreaterThan(3_600_000);
  });

  it('agreement item is private and short-lived', () => {
    expect(CACHE_HINTS.agreementItem.cacheScope).toBe('private');
    expect(CACHE_HINTS.agreementItem.ttlMs).toBeLessThanOrEqual(60_000);
  });
});
