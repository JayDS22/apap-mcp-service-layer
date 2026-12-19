#!/usr/bin/env node
/**
 * Stdio entry point for Claude Desktop (and any other MCP client that spawns
 * servers over stdio).
 *
 * Zero external dependencies: defaults to in-memory seeded data. Postgres is
 * opt-in via APAP_DATA_MODE=postgres. SQLite is a Phase 2 item.
 *
 * ALL logs go to stderr; stdout is reserved for MCP JSON-RPC frames.
 */

// Must happen before any dynamic import that transitively loads the logger.
// Static imports would evaluate before this line in ESM module initialization,
// so the handler/data imports are deferred into main().
process.env.APAP_LOG_DESTINATION ??= 'stderr';

const HELP = `apap-mcp — MCP server for the Accord Project / APAP agreement protocol.

USAGE
  apap-mcp                    Start the server over stdio (for Claude Desktop)
  apap-mcp --help             Print this help
  apap-mcp --version          Print the package version

ENVIRONMENT
  APAP_DATA_MODE=memory       In-memory seeded dataset (default)
  APAP_DATA_MODE=postgres     Requires POSTGRES_* env vars (see README.md)

TOOLS EXPOSED
  listAgreements, getAgreement, listTemplates, getTemplate,
  convert-agreement-to-format, trigger-agreement

See INSTALL.md for the 30-second Claude Desktop walkthrough.
`;

function log(...args: unknown[]): void {
  process.stderr.write(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, resolve } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(await readFile(resolve(here, '..', '..', 'package.json'), 'utf8')) as { version: string };
    process.stdout.write(pkg.version + '\n');
    return;
  }

  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { createMcpServer } = await import('../handlers/mcp.js');
  const { createMemoryDataSource, createPostgresDataSource } = await import('../data/dataSource.js');
  const { randomUUID } = await import('node:crypto');
  const { subscriptionRegistry } = await import('../services/index.js');

  const mode = (process.env.APAP_DATA_MODE ?? 'memory').toLowerCase();
  let ds;
  switch (mode) {
    case 'memory':
      log(`[apap-mcp] data mode: memory (seeded fixtures)`);
      ds = createMemoryDataSource();
      break;
    case 'postgres': {
      log(`[apap-mcp] data mode: postgres`);
      const { getDatabase } = await import('../db/client.js');
      ds = createPostgresDataSource(getDatabase());
      break;
    }
    case 'sqlite':
      log(`[apap-mcp] data mode: sqlite is not yet implemented, falling back to memory. See INSTALL.md.`);
      ds = createMemoryDataSource();
      break;
    default:
      log(`[apap-mcp] unknown APAP_DATA_MODE "${mode}", using memory`);
      ds = createMemoryDataSource();
  }

  // Stdio transport = one long-lived session per subprocess. A stable sentinel
  // id is fine for the subscriptionRegistry's session-keying.
  const stdioSessionId = `stdio-${randomUUID()}`;
  const server = createMcpServer(ds, () => stdioSessionId);
  const transport = new StdioServerTransport();

  const shutdown = async (signal: string) => {
    log(`[apap-mcp] received ${signal}, shutting down`);
    try {
      subscriptionRegistry.clearSession(stdioSessionId);
      await server.close();
    } catch (err) {
      log(`[apap-mcp] error during shutdown:`, err instanceof Error ? err.message : String(err));
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await server.connect(transport);
  log(`[apap-mcp] ready on stdio`);
}

main().catch((err) => {
  log(`[apap-mcp] fatal startup error:`, err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
