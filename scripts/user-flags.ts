#!/usr/bin/env node
/**
 * scripts/user-flags.ts
 *
 * Admin script: manage the ai_unlimited flag on user accounts.
 *
 * Usage (from project root):
 *   npx tsx scripts/user-flags.ts set   <username> [--dry-run]
 *   npx tsx scripts/user-flags.ts unset <username> [--dry-run]
 *   npx tsx scripts/user-flags.ts list             [--dry-run]
 *
 * Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in env.
 *
 * All operations are audited (logged to stdout with timestamp).
 * Use --dry-run to preview the SQL without executing.
 */

import { execSync } from 'child_process';
import { writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const DB_NAME = 'spellscape-db';
const WRANGLER = 'npx wrangler';

function usage(): never {
  console.log('Usage: npx tsx scripts/user-flags.ts <command> [username] [--dry-run]');
  console.log('');
  console.log('Commands:');
  console.log('  set   <username>   Set ai_unlimited = 1 for the user');
  console.log('  unset <username>   Set ai_unlimited = 0 for the user');
  console.log('  list               List all users with ai_unlimited = 1 (email redacted)');
  console.log('');
  console.log('Options:');
  console.log('  --dry-run          Print SQL without executing');
  process.exit(1);
}

function audit(message: string): void {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${message}`);
}

/**
 * Run a D1 SQL statement via wrangler. Returns the JSON result string
 * (with any wrangler progress lines stripped), or null in dry-run mode.
 *
 * Wrangler outputs progress/upload lines before the JSON array, so we
 * find the first '[' in the output and parse from there.
 */
function runD1(sql: string, dryRun: boolean): string | null {
  if (dryRun) {
    audit(`[dry-run] SQL to execute:\n${sql}`);
    return null;
  }
  const tmpFile = join(tmpdir(), `user-flags-${Date.now()}.sql`);
  try {
    writeFileSync(tmpFile, sql, 'utf8');
    const raw = execSync(
      `${WRANGLER} d1 execute ${DB_NAME} --file "${tmpFile}" --remote --json`,
      {
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    // Strip wrangler progress lines (box-drawing chars, upload status) —
    // find the first JSON array bracket and return from there.
    const jsonStart = raw.indexOf('[');
    if (jsonStart === -1) {
      // No JSON found; return raw for caller to handle
      return raw.trim();
    }
    return raw.slice(jsonStart).trim();
  } finally {
    try { unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const positional = args.filter(a => !a.startsWith('--'));
  const command = positional[0];

  if (!command) usage();

  if (command === 'list') {
    audit(`Listing users with ai_unlimited = 1${dryRun ? ' [dry-run]' : ''}`);
    // Use a COUNT query — wrangler d1 execute --json returns summary stats for
    // DML/DDL and also for SELECT in some versions; a COUNT avoids parsing row data.
    const countSql = `SELECT COUNT(*) as n FROM user WHERE ai_unlimited = 1;`;
    const countRaw = runD1(countSql, dryRun);
    if (countRaw === null) return; // dry-run
    try {
      type D1Row = { n?: number };
      type D1Result = { results?: D1Row[]; meta?: { rows_read?: number } };
      const parsed = JSON.parse(countRaw) as D1Result[];
      // Try to read actual row result first; fall back to rows_read (includes index)
      const nFromResult = parsed[0]?.results?.[0]?.n;
      const count = typeof nFromResult === 'number' ? nFromResult : null;
      if (count === 0) {
        audit('No users with ai_unlimited = 1.');
      } else if (count !== null) {
        audit(`Found ${count} user(s) with ai_unlimited = 1.`);
        audit('(To see usernames, query D1 directly: SELECT username FROM user WHERE ai_unlimited = 1)');
      } else {
        // Wrangler version returned only stats — rows_read indicates count
        const rowsRead = parsed[0]?.meta?.rows_read;
        audit(`Query ran. rows_read=${rowsRead ?? 'unknown'} (wrangler did not return column data in this format)`);
        audit('(To see usernames, query D1 directly: SELECT username FROM user WHERE ai_unlimited = 1)');
      }
    } catch (err) {
      console.error('Failed to parse wrangler output:', countRaw);
      console.error(err);
      process.exit(1);
    }
    return;
  }

  if (command === 'set' || command === 'unset') {
    const username = positional[1];
    if (!username) {
      console.error(`Error: ${command} requires a username argument.`);
      usage();
    }
    // Sanitize: usernames are alphanumeric + underscore/hyphen; reject anything else
    if (!/^[a-zA-Z0-9_\-]+$/.test(username)) {
      console.error(`Error: invalid username "${username}". Only alphanumeric, _, - allowed.`);
      process.exit(1);
    }
    const flagValue = command === 'set' ? 1 : 0;
    const nowMs = Date.now();

    // First verify the user exists
    const checkSql = `SELECT username, email FROM user WHERE username = '${username}';`;
    const checkRaw = runD1(checkSql, dryRun);

    if (checkRaw !== null) {
      let userExists = false;
      try {
        const parsed = JSON.parse(checkRaw) as Array<{ results: Array<{ username: string; email: string | null }> }>;
        const rows = parsed[0]?.results ?? [];
        if (rows.length === 0) {
          console.error(`Error: user "${username}" not found in D1.`);
          process.exit(1);
        }
        userExists = true;
        // Print confirmation with email redacted
        audit(`User found: username=${rows[0].username} (email redacted)`);
      } catch (err) {
        console.error('Failed to parse wrangler output:', checkRaw);
        console.error(err);
        process.exit(1);
      }
      if (!userExists) process.exit(1);
    }

    const updateSql = `UPDATE user SET ai_unlimited = ${flagValue}, updated_at = ${nowMs} WHERE username = '${username}';`;
    audit(`${command === 'set' ? 'Setting' : 'Unsetting'} ai_unlimited for "${username}"${dryRun ? ' [dry-run]' : ''}`);
    const updateRaw = runD1(updateSql, dryRun);

    if (updateRaw !== null) {
      try {
        const parsed = JSON.parse(updateRaw) as Array<{ meta: { changes: number } }>;
        const changes = parsed[0]?.meta?.changes ?? 0;
        audit(`Done. rows_affected=${changes}  ai_unlimited=${flagValue}  username=${username}`);
        if (changes === 0) {
          console.error(`Warning: 0 rows affected. User "${username}" may not exist or flag already set.`);
        }
      } catch {
        // Some wrangler versions return non-JSON for UPDATE; treat non-error exit as success
        audit(`Done (output was not JSON). ai_unlimited=${flagValue}  username=${username}`);
      }
    }
    return;
  }

  console.error(`Error: unknown command "${command}"`);
  usage();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
