/**
 * Thin abstraction over the data backend so the MCP server can run in three
 * modes without touching tool handlers:
 *
 *   - postgres: current production path, delegates to the Drizzle-backed
 *     service functions in src/services.
 *   - memory:   in-process arrays seeded from src/fixtures. No external
 *     deps. Default for the Claude Desktop npx install.
 *
 * (sqlite mode is a Phase 2 item; see INSTALL.md.)
 *
 * Methods mirror the subset of the service layer that MCP tools actually
 * call. Each factory returns an object; no classes, no DI container.
 */

import type { Database } from '../db/client.js';
import type { AgreementRow, TemplateRow } from '../db/schema.js';
import {
  listAgreements as pgListAgreements,
  getAgreementById as pgGetAgreementById,
  listTemplates as pgListTemplates,
  getTemplateById as pgGetTemplateById,
  convertAgreement as pgConvertAgreement,
  triggerAgreement as pgTriggerAgreement,
} from '../services/index.js';
import {
  AgreementNotFoundError,
  TemplateNotFoundError,
  AgreementConversionError,
  InvalidPayloadError,
} from '../services/errors.js';
import { subscriptionRegistry } from '../services/subscriptionRegistry.js';

import templateFixtures from '../fixtures/templates.json' with { type: 'json' };
import agreementFixtures from '../fixtures/agreements.json' with { type: 'json' };

export interface DataSource {
  listAgreements(): Promise<AgreementRow[]>;
  getAgreementById(id: number): Promise<AgreementRow>;
  listTemplates(): Promise<TemplateRow[]>;
  getTemplateById(id: number): Promise<TemplateRow>;
  convertAgreement(id: number, format: 'html' | 'markdown'): Promise<string>;
  triggerAgreement(id: number, payload: string): Promise<Record<string, unknown>>;
}

export function createPostgresDataSource(db: Database): DataSource {
  return {
    listAgreements: () => pgListAgreements(db),
    getAgreementById: (id) => pgGetAgreementById(db, id),
    listTemplates: () => pgListTemplates(db),
    getTemplateById: (id) => pgGetTemplateById(db, id),
    convertAgreement: (id, format) => pgConvertAgreement(db, id, format),
    triggerAgreement: (id, payload) => pgTriggerAgreement(db, id, payload),
  };
}

export function createMemoryDataSource(): DataSource {
  const agreements: AgreementRow[] = (agreementFixtures as AgreementRow[]).map((a) => ({ ...a }));
  const templates: TemplateRow[] = (templateFixtures as TemplateRow[]).map((t) => ({ ...t }));

  return {
    async listAgreements() {
      return agreements.map((a) => ({ ...a }));
    },

    async getAgreementById(id) {
      const found = agreements.find((a) => a.id === id);
      if (!found) throw new AgreementNotFoundError(id);
      return { ...found };
    },

    async listTemplates() {
      return templates.map((t) => ({ ...t }));
    },

    async getTemplateById(id) {
      const found = templates.find((t) => t.id === id);
      if (!found) throw new TemplateNotFoundError(id);
      return { ...found };
    },

    async convertAgreement(id, format) {
      const agreement = agreements.find((a) => a.id === id);
      if (!agreement) throw new AgreementNotFoundError(id);
      const template = agreement.template
        ? templates.find((t) => t.uri === agreement.template) ?? null
        : null;
      try {
        return renderAgreement(agreement, template, format);
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : 'Unknown rendering error';
        throw new AgreementConversionError(id, format, reason);
      }
    },

    async triggerAgreement(id, payload) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        throw new InvalidPayloadError('Payload must be valid JSON', {
          agreementId: id,
          receivedType: typeof payload,
        });
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new InvalidPayloadError('Payload must be a JSON object', { agreementId: id });
      }
      const parsedObj = parsed as Record<string, unknown>;

      const agreement = agreements.find((a) => a.id === id);
      if (!agreement) throw new AgreementNotFoundError(id);

      const prevState =
        typeof agreement.state === 'object' && agreement.state !== null
          ? (agreement.state as Record<string, unknown>)
          : {};
      const newState = {
        ...prevState,
        lastTrigger: parsedObj,
        triggeredAt: new Date().toISOString(),
      };
      agreement.state = newState;

      // Fan out to any MCP session subscribed to this agreement's resource URI.
      // The Postgres path notifies through agreementService; the memory path
      // mutated state silently prior to v0.3, so stdio + Claude Desktop never
      // saw push updates.
      subscriptionRegistry.notify(`apap://agreements/${agreement.id}`);

      const incomingClass = typeof parsedObj.$class === 'string' ? parsedObj.$class : null;
      return {
        agreementId: agreement.id,
        status: agreement.agreementStatus,
        state: newState,
        response: {
          ...parsedObj,
          $class: incomingClass
            ? incomingClass.replace('Request', 'Response')
            : 'org.accordproject.protocol@1.0.0.TriggerResponse',
          processed: true,
        },
      };
    },
  };
}

function renderAgreement(
  agreement: AgreementRow,
  template: { displayName?: string | null; uri: string } | null,
  format: 'html' | 'markdown',
): string {
  const data = agreement.data as Record<string, unknown>;
  const title = template?.displayName ?? template?.uri ?? `Agreement #${agreement.id}`;
  const status = agreement.agreementStatus;
  const dataStr = JSON.stringify(data, null, 2);

  if (format === 'html') {
    return [
      '<!DOCTYPE html>',
      '<html><head><meta charset="utf-8">',
      `<title>${escapeHtml(title)}</title>`,
      '<style>body{font-family:sans-serif;max-width:800px;margin:2rem auto;padding:0 1rem}',
      'pre{background:#f5f5f5;padding:1rem;overflow-x:auto;border-radius:4px}',
      '.status{display:inline-block;padding:2px 8px;border-radius:4px;font-size:0.85rem;',
      'background:#e8f5e9;color:#2e7d32}</style></head><body>',
      `<h1>${escapeHtml(title)}</h1>`,
      `<p>Status: <span class="status">${escapeHtml(status)}</span></p>`,
      `<h2>Agreement Data</h2>`,
      `<pre>${escapeHtml(dataStr)}</pre>`,
      '</body></html>',
    ].join('\n');
  }

  return [
    `# ${title}`,
    '',
    `**Status:** ${status}`,
    '',
    '## Agreement Data',
    '',
    '```json',
    dataStr,
    '```',
  ].join('\n');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
