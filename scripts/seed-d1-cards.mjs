#!/usr/bin/env node
/**
 * seed-d1-cards.mjs
 *
 * Fetches MTG card data from Scryfall (locally, where Cloudflare IPs are not
 * blocked) and writes it to spellscape-db D1 via wrangler d1 execute --remote.
 *
 * Run from project root:
 *   node scripts/seed-d1-cards.mjs
 *
 * Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in env.
 */

import { execSync, execFileSync } from 'child_process';
import { writeFileSync, unlinkSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SCRYFALL_BASE = 'https://api.scryfall.com';
const SCRYFALL_DELAY_MS = 150; // conservative — be a good citizen
const MONTHS_BACK = 24;
const CACHEABLE_SET_TYPES = new Set([
  'expansion', 'core', 'masters', 'draft_innovation', 'alchemy',
]);
const UA = 'Spellscape/1.0 contact@spellscape.app';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function scryfallGet(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (r.status === 429) {
    console.log('  429 — sleeping 2s…');
    await sleep(2000);
    return fetch(url, { headers: { 'User-Agent': UA } });
  }
  return r;
}

function escapeSql(v) {
  if (v === null || v === undefined) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

// Write a batch of SQL to a temp file and execute via wrangler
async function flushBatch(stmts, batchNum) {
  if (stmts.length === 0) return;
  const sql = stmts.join('\n');
  const tmpFile = join(tmpdir(), `spellscape-seed-${batchNum}.sql`);
  writeFileSync(tmpFile, sql, 'utf8');
  try {
    execFileSync(
      'npx', ['wrangler', 'd1', 'execute', 'spellscape-db', '--remote', '--file', tmpFile],
      { stdio: ['ignore', 'pipe', 'pipe'], env: process.env }
    );
    console.log(`  batch ${batchNum} flushed (${stmts.length} rows)`);
  } catch (e) {
    console.error(`  batch ${batchNum} FAILED:`, e.stderr?.toString() ?? e.message);
    throw e;
  } finally {
    if (existsSync(tmpFile)) unlinkSync(tmpFile);
  }
}

async function main() {
  // ── 1. Fetch sets ────────────────────────────────────────────────────────────
  console.log('Fetching Scryfall /sets…');
  const setsRes = await scryfallGet(`${SCRYFALL_BASE}/sets`);
  if (!setsRes.ok) {
    console.error(`Scryfall /sets failed: ${setsRes.status}`);
    process.exit(1);
  }
  const setsBody = await setsRes.json();

  const cutoffDate = new Date(
    Date.now() - MONTHS_BACK * 30.5 * 24 * 3600 * 1000
  ).toISOString().slice(0, 10);

  const eligible = setsBody.data
    .filter(s => CACHEABLE_SET_TYPES.has(s.set_type))
    .filter(s => s.released_at >= cutoffDate)
    .sort((a, b) => b.released_at.localeCompare(a.released_at));

  console.log(`Cutoff: ${cutoffDate} → ${eligible.length} eligible sets`);
  eligible.forEach(s => console.log(`  ${s.code}  ${s.released_at}  ${s.name}`));

  // ── 2. Fetch and insert cards per set ────────────────────────────────────────
  let batchNum = 0;
  let pending = [];
  const BATCH_SIZE = 50; // 50 inserts per wrangler call

  for (const set of eligible) {
    console.log(`\nSyncing ${set.code} (${set.name})…`);
    let url = `${SCRYFALL_BASE}/cards/search?q=e:${set.code}&unique=cards&order=name`;
    let page = 0;
    let cardCount = 0;

    while (url) {
      await sleep(SCRYFALL_DELAY_MS);
      const r = await scryfallGet(url);
      if (!r.ok) {
        console.error(`  search failed for ${set.code}: ${r.status}`);
        break;
      }
      const body = await r.json();
      page++;

      for (const card of body.data) {
        const stmt = `INSERT OR IGNORE INTO cards_cache `
          + `(id, name, mana_cost, type_line, oracle_text, colors, color_identity, legalities, set_code, released_at) `
          + `VALUES (`
          + [
              card.id,
              card.name,
              card.mana_cost ?? null,
              card.type_line ?? null,
              card.oracle_text ?? null,
              JSON.stringify(card.colors ?? []),
              JSON.stringify(card.color_identity ?? []),
              JSON.stringify(card.legalities ?? {}),
              set.code,
              set.released_at,
            ].map(escapeSql).join(', ')
          + `);`;
        pending.push(stmt);
        cardCount++;

        if (pending.length >= BATCH_SIZE) {
          batchNum++;
          await flushBatch(pending, batchNum);
          pending = [];
        }
      }

      url = body.has_more ? (body.next_page ?? null) : null;
    }

    console.log(`  ${set.code}: ${cardCount} cards (${page} pages)`);
  }

  // Flush remainder
  if (pending.length > 0) {
    batchNum++;
    await flushBatch(pending, batchNum);
  }

  // ── 3. Summary ───────────────────────────────────────────────────────────────
  console.log('\nSeeding complete.');
  try {
    const out = execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'spellscape-db', '--remote', '--command',
       'SELECT COUNT(*) as n FROM cards_cache; SELECT COUNT(DISTINCT set_code) as sets FROM cards_cache;'],
      { env: process.env }
    );
    console.log(out.toString());
  } catch (e) {
    console.error('Count query failed:', e.message);
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
