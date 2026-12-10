// Spellscape API — Cloudflare Worker + D1
//
// Routes:
//   POST   /devices                           → create/return anonymous device
//   GET    /collection/:device_id             → list owned card names
//   POST   /collection/:device_id             → sync owned cards
//   GET    /decks/:device_id                  → list decks
//   GET    /decks/:device_id/:deck_id         → get single deck
//   POST   /decks/:device_id                  → save/update deck
//   DELETE /decks/:device_id/:deck_id         → delete a deck
//   PUT    /api/deck/:id/publish              → publish deck as public (auth required)
//   GET    /api/shared/:username/:slug        → fetch a public deck by vanity URL
//   GET    /api/shared/recent                 → list recently published public decks
//   POST   /link/create/:device_id            → generate 6-char link code
//   POST   /link/join/:device_id              → join via link code
//
//   GET/POST /api/auth/*                      → better-auth handler
//   POST   /api/passkey/register-options      → WebAuthn reg challenge
//   POST   /api/passkey/register              → verify + store passkey
//   POST   /api/passkey/auth-options          → WebAuthn auth challenge
//   POST   /api/passkey/authenticate          → verify passkey + session
//   GET    /api/passkey/list                  → list user's passkeys
//   DELETE /api/passkey/:id                   → remove a passkey
//   POST   /api/migration/device-to-account   → migrate anon device data
//
//   POST   /api/ai/search                     → AI card search (allowlisted users)
//   POST   /api/ai/chat                       → AI chat with deck ops (allowlisted users)
//   GET    /api/ai/chat-history/:deck_id      → load saved chat history (authenticated)
//   PUT    /api/ai/chat-history/:deck_id      → save chat history (authenticated)
//   DELETE /api/ai/chat-history/:deck_id      → clear chat history (authenticated)
//   POST   /api/ai/generate-deck              → AI deck generation (allowlisted users)
//   POST   /api/ai/archetype                  → archetype detection (authenticated users)
//   POST   /api/ai/explain                    → explain a card in deck context (allowlisted users)
//   POST   /api/ai/sideboard                  → sideboard guide vs opponent list (allowlisted users)
//   POST   /api/ai/upgrade                   → upgrade path ranked by price impact (allowlisted users)
//   GET    /api/ai/usage                      → current user's AI usage this month
//
//   GET    /api/admin/ai-allowlist            → list allowlist (ADMIN_SECRET)
//   POST   /api/admin/ai-allowlist            → add/remove username (ADMIN_SECRET)
//   POST   /api/admin/sync                    → trigger card cache sync + set probes (ADMIN_SECRET)
//
//   POST   /api/decks/:id/results             → record a match result (Phase 2)
//   GET    /api/decks/:id/results             → recent match log across all commits (last 50)
//   GET    /api/decks/:id/commits/:cId/results → list results for a commit (Phase 2)
//   GET    /api/decks/:id/matchups             → aggregate W/L/D by opponent (Phase 2)

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { makeAuth, type Env as AuthEnv } from './auth';
import {
  handleRegisterOptions,
  handleRegister,
  handleAuthOptions,
  handleAuthenticate,
} from './passkey';

// ── Env type ─────────────────────────────────────────────────────────────────

type Env = AuthEnv & {
  WEBAUTHN_RPID?: string;
  GATEWAY_TOKEN?: string;
  ADMIN_SECRET?: string;
  AI_KV: KVNamespace;
};

const ALLOWED_ORIGINS = [
  'https://prmichaelsen.github.io',
  'http://localhost:8742',
  'http://127.0.0.1:8742',
];

const GATEWAY_BASE = 'https://gateway.reflecttech.ai';

// ── AI pricing (Claude Opus 5.5 list prices per originator directive) ─────────
// input $4/M, output $20/M, cache_creation $5/M, cache_read $0.20/M
const PRICE_INPUT_PER_M          = 4.00;
const PRICE_OUTPUT_PER_M         = 20.00;
const PRICE_CACHE_CREATION_PER_M = 5.00;
const PRICE_CACHE_READ_PER_M     = 0.20;

// ── Model config ──────────────────────────────────────────────────────────────
const AI_MODEL = 'claude-opus-5-5';

// ── Scryfall ──────────────────────────────────────────────────────────────────
const SCRYFALL_BASE = 'https://api.scryfall.com';
// Set types eligible for card cache (Arena-playable)
const CACHEABLE_SET_TYPES = new Set([
  'expansion', 'core', 'masters', 'draft_innovation', 'alchemy',
]);
// Maximum sets to sync per cron run (keeps single run well under 30s)
const MAX_SETS_PER_CRON = 3;
// Delay between Scryfall paginated requests (ms)
const SCRYFALL_DELAY_MS = 75;

// ── Caps ──────────────────────────────────────────────────────────────────────
const MONTHLY_LIMIT_USD     = 1.00;  // per user per month
const DAILY_GLOBAL_USD      = 3.00;  // across all users per day (cost-based)
const DECK_GEN_DAILY_LIMIT  = 3;     // per-user deck-gen limit per day
const SEARCH_DAILY_LIMIT    = 10;    // per-user AI search limit per day
const EXPLAIN_DAILY_LIMIT   = 20;    // per-user explain limit per day
const SIDEBOARD_DAILY_LIMIT = 5;     // per-user sideboard guide limit per day
const SIDEBOARD_MAX         = 15;    // max sideboard cards
const UPGRADE_DAILY_LIMIT   = 3;     // per-user upgrade path limit per day
const COACH_DAILY_LIMIT     = 2;     // per-user deck coach limit per day
const BASIC_LANDS = new Set([        // exempt from copy limits and backfill source
  'Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes',
]);

// ── Scryfall helpers ──────────────────────────────────────────────────────────

/** Minimal delay between Scryfall requests in the cron handler. */
function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** Fetch a single Scryfall JSON page, retrying once on 429. */
async function scryfallFetch(url: string): Promise<Response> {
  const headers = { 'User-Agent': 'Spellscape/1.0 contact@spellscape.app' };
  const r = await fetch(url, { headers });
  if (r.status === 429) {
    await sleep(2000);
    return fetch(url, { headers });
  }
  return r;
}

// ── App ───────────────────────────────────────────────────────────────────────

const app = new Hono<{ Bindings: Env }>();

app.use('*', cors({
  origin: (origin) => ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  exposeHeaders: ['Set-Cookie'],
  credentials: true,
  maxAge: 86400,
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function randomHex(len: number): string {
  const arr = new Uint8Array(Math.ceil(len / 2));
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('').slice(0, len);
}

function randomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  for (const b of arr) s += chars[b % chars.length];
  return s;
}

function isValidDeviceId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
}

function isValidUuid(id: unknown): id is string {
  return typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

/**
 * When a deck_id is a UUID, verify it belongs to the authenticated user.
 * Content-hash and timestamp-based IDs (non-UUID) are automatically allowed —
 * they're keyed by username in ai_chat_history, so privacy is enforced by username.
 * Returns true when ownership is confirmed or deck_id is not a UUID.
 */
async function verifyDeckOwnership(
  db: D1Database,
  userId: string,
  deckId: string,
): Promise<boolean> {
  if (!isValidUuid(deckId)) return true;
  const row = await db.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, userId).first<{ id: string }>();
  return !!row;
}

function genUuid(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** Returns 'YYYY-MM' for the current UTC month. */
function currentMonth(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Returns 'YYYY-MM-DD' for the current UTC date. */
function currentDate(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** Compute cost in USD from token counts. */
function computeCostUsd(usage: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}): number {
  return (
    (usage.input_tokens                   * PRICE_INPUT_PER_M          / 1_000_000) +
    (usage.output_tokens                  * PRICE_OUTPUT_PER_M         / 1_000_000) +
    ((usage.cache_creation_input_tokens ?? 0) * PRICE_CACHE_CREATION_PER_M / 1_000_000) +
    ((usage.cache_read_input_tokens      ?? 0) * PRICE_CACHE_READ_PER_M     / 1_000_000)
  );
}

// ── AI unlimited flag ─────────────────────────────────────────────────────────

/**
 * Returns true when the user has ai_unlimited = 1 in the user table.
 * Unlimited users skip all per-user and global AI caps; their usage
 * is still logged to ai_usage but does NOT increment the global daily
 * KV cap, so other users' budgets are unaffected.
 */
async function getUserAiUnlimited(db: D1Database, username: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT ai_unlimited FROM user WHERE username = ?`
  ).bind(username).first<{ ai_unlimited: number }>();
  return (row?.ai_unlimited ?? 0) === 1;
}

// ── AI shared types + helpers ─────────────────────────────────────────────────

type AiUsageTokens = {
  input_tokens:                number;
  output_tokens:               number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens:     number;
};

function zeroTokens(): AiUsageTokens {
  return { input_tokens: 0, output_tokens: 0,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}

function addTokens(a: AiUsageTokens, b: Partial<AiUsageTokens>): AiUsageTokens {
  return {
    input_tokens:                a.input_tokens                + (b.input_tokens                ?? 0),
    output_tokens:               a.output_tokens               + (b.output_tokens               ?? 0),
    cache_creation_input_tokens: a.cache_creation_input_tokens + (b.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens:     a.cache_read_input_tokens     + (b.cache_read_input_tokens     ?? 0),
  };
}

/**
 * Extract the front face of a multi-part card name.
 * "Central Elevator // Promising Stairs" → "Central Elevator"
 * "Lightning Bolt" → "Lightning Bolt"
 */
function frontFaceName(name: string): string {
  const idx = name.indexOf(' // ');
  return idx >= 0 ? name.slice(0, idx).trim() : name;
}

/**
 * Look up legalities for a list of card names in the D1 card cache.
 *
 * Handles multi-part card names (Rooms, split, adventure, DFC):
 * - Names WITH ' // ' are looked up by exact match (D1 stores full Oracle names).
 * - Names WITHOUT ' // ' are also checked as the front face of a multi-part card
 *   via LIKE 'name // %', in case the AI returned only the front face.
 *
 * Returns a Map: canonical D1 name → parsed legalities object.
 * Also maps front faces to the same legalities so callers can resolve
 * either form to the legality data.
 */
async function lookupCardLegalities(
  db: D1Database,
  names: string[],
): Promise<Map<string, Record<string, string>>> {
  if (!names.length) return new Map();

  const ph = names.map(() => '?').join(',');
  const frontFaceOnly = names.filter(n => !n.includes(' // '));
  let sql = `SELECT name, legalities FROM cards_cache WHERE name IN (${ph})`;
  const bindings: string[] = [...names];

  if (frontFaceOnly.length > 0) {
    const likeParts = frontFaceOnly.map(() => `name LIKE ?`).join(' OR ');
    sql += ` OR (${likeParts})`;
    bindings.push(...frontFaceOnly.map(n => `${n} // %`));
  }

  const rows = await db.prepare(sql).bind(...bindings)
    .all<{ name: string; legalities: string }>();

  const result = new Map<string, Record<string, string>>();
  for (const row of (rows.results ?? [])) {
    try {
      const leg = JSON.parse(row.legalities) as Record<string, string>;
      result.set(row.name, leg);
      // Also index by front face so callers using front-face-only names get a hit
      if (row.name.includes(' // ')) {
        const front = row.name.split(' // ')[0].trim();
        if (!result.has(front)) result.set(front, leg);
      }
    } catch { /* skip bad rows */ }
  }
  return result;
}

/** FNV-1a 32-bit hash, returned as 8-char hex. */
function fnv1a32(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Stable content-hash of a mainboard for archetype cache lookups. */
function mainboardHash(entries: Array<{ name: string; count: number }>): string {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  return fnv1a32(sorted.map(e => `${e.name}:${e.count}`).join(','));
}

/** Call the AI gateway with structured JSON output. Returns parsed result + raw usage tokens. */
async function callGatewayStructured<T>(
  token: string,
  system: string,
  userMsg: string,
  schema: unknown,
  maxTokens: number,
): Promise<{ result: T | null; tokens: Partial<AiUsageTokens> }> {
  const payload = {
    model:      AI_MODEL,
    max_tokens: maxTokens,
    system,
    output_config: {
      effort: 'low' as const,
      format: { type: 'json_schema' as const, schema },
    },
    messages: [{ role: 'user', content: userMsg }],
  };

  let res: Response;
  try {
    res = await fetch(`${GATEWAY_BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('[AI gateway] fetch error:', err);
    return { result: null, tokens: {} };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('[AI gateway] error', res.status, errText);
    return { result: null, tokens: {} };
  }

  let body: {
    content?:    Array<{ type: string; text?: string }>;
    usage?:      Partial<AiUsageTokens>;
    stop_reason?: string;
  };
  try { body = await res.json(); } catch { return { result: null, tokens: {} }; }

  const tb = body.content?.find(b => b.type === 'text');
  if (!tb?.text) {
    console.error('[AI gateway] no text block; stop_reason=', body.stop_reason);
    return { result: null, tokens: body.usage ?? {} };
  }

  try {
    return { result: JSON.parse(tb.text) as T, tokens: body.usage ?? {} };
  } catch {
    return { result: null, tokens: body.usage ?? {} };
  }
}

// ── better-auth handler ───────────────────────────────────────────────────────

app.on(['GET', 'POST'], '/api/auth/*', (c) => {
  const auth = makeAuth(c.env);
  return auth.handler(c.req.raw);
});

// ── Passkey routes ────────────────────────────────────────────────────────────

// Generate passkey registration challenge.
// Requires the user to be signed in first (via username+password).
app.post('/api/passkey/register-options', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in first' }, 401);
  }
  return handleRegisterOptions(
    c.env.DB,
    c.env,
    session.user.id,
    // username plugin adds .username to the user object
    (session.user as unknown as { username: string }).username ?? session.user.name ?? session.user.id,
  );
});

// Verify and store a registered passkey.
app.post('/api/passkey/register', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in first' }, 401);
  }
  const body = await c.req.json();
  return handleRegister(c.env.DB, c.env, session.user.id, body);
});

// Generate passkey authentication challenge (no session required).
app.post('/api/passkey/auth-options', async (c) => {
  return handleAuthOptions(c.env.DB, c.env);
});

// Verify passkey and issue a better-auth session for the matched user.
app.post('/api/passkey/authenticate', async (c) => {
  let body: { credential?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Request body must be valid JSON' }, 400);
  }
  if (!body?.credential || typeof body.credential !== 'object') {
    return c.json({ error: 'credential is required' }, 400);
  }
  const result = await handleAuthenticate(c.env.DB, c.env, body as Parameters<typeof handleAuthenticate>[2]);

  if (result instanceof Response) return result;

  // Look up user in better-auth's user table
  const userRow = await c.env.DB.prepare(
    `SELECT id, name, email FROM user WHERE id = ?`
  ).bind(result.userId).first<{ id: string; name: string; email: string | null }>();

  if (!userRow) {
    return c.json({ error: 'user not found' }, 401);
  }

  // Create a better-auth session for this user.
  // better-auth doesn't expose a public server-side "create session for user"
  // API, so we insert directly into the session table the same way it does.
  const sessionToken   = randomHex(32);
  const sessionId      = genUuid();
  const now            = Date.now();
  const expiresAt      = now + 30 * 24 * 60 * 60 * 1000; // 30 days

  await c.env.DB.prepare(
    `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(sessionId, expiresAt, sessionToken, now, now, userRow.id).run();

  // Return session token in a cookie matching better-auth's default name.
  // Also return it in the response body so cross-origin SPA clients (iOS Safari)
  // can store it in localStorage and send via Authorization: Bearer header,
  // working around ITP third-party cookie blocking.
  const cookieValue = `better-auth.session_token=${sessionToken}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=${30*24*60*60}`;
  return c.json(
    { ok: true, userId: userRow.id, name: userRow.name, token: sessionToken },
    200,
    { 'Set-Cookie': cookieValue },
  );
});

// ── Passkey list + remove ─────────────────────────────────────────────────────

// List passkeys for the signed-in user (name, device_type, created_at, last_used)
app.get('/api/passkey/list', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const rows = await c.env.DB.prepare(
    `SELECT id, name, device_type, backed_up, created_at, last_used
     FROM passkeys WHERE user_id = ? ORDER BY created_at ASC`
  ).bind(session.user.id).all<{
    id: string;
    name: string | null;
    device_type: string | null;
    backed_up: number;
    created_at: number;
    last_used: number | null;
  }>();

  return c.json({ passkeys: rows.results ?? [] });
});

// Remove a passkey. Guard: cannot remove the last sign-in method.
app.delete('/api/passkey/:id', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const credId = c.req.param('id');
  if (!credId) return c.json({ error: 'missing id' }, 400);

  // Verify this passkey belongs to the user
  const row = await c.env.DB.prepare(
    `SELECT id FROM passkeys WHERE id = ? AND user_id = ?`
  ).bind(credId, session.user.id).first<{ id: string }>();
  if (!row) return c.json({ error: 'passkey not found' }, 404);

  // Guard: if this is the last passkey, check there's a password
  const count = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?`
  ).bind(session.user.id).first<{ n: number }>();
  if ((count?.n ?? 0) <= 1) {
    // Check if user has a password (better-auth stores it in the account table)
    const hasPassword = await c.env.DB.prepare(
      `SELECT 1 FROM account WHERE user_id = ? AND provider_id = 'credential'`
    ).bind(session.user.id).first();
    if (!hasPassword) {
      return c.json({
        error: 'Cannot remove your only passkey with no password set. Add a password first.',
      }, 400);
    }
  }

  await c.env.DB.prepare(
    `DELETE FROM passkeys WHERE id = ? AND user_id = ?`
  ).bind(credId, session.user.id).run();

  return c.json({ ok: true });
});

// ── Anonymous device migration ────────────────────────────────────────────────

// Migrate anonymous device data (decks + collection) into the signed-in account.
// Idempotent: once a device_id is marked migrated, subsequent calls are no-ops.
app.post('/api/migration/device-to-account', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const body = await c.req.json().catch(() => ({})) as { device_id?: unknown };
  const deviceId = body.device_id;
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  // Already migrated?
  const already = await c.env.DB.prepare(
    `SELECT device_id FROM device_migrations WHERE device_id = ?`
  ).bind(deviceId).first();
  if (already) return c.json({ ok: true, decks_moved: 0, cards_moved: 0, already: true });

  const userId = session.user.id;
  const now    = Date.now();

  // Resolve device: follow linked_to chain (old pairing)
  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  if (!device) {
    // No device row — nothing to migrate; mark it so we don't retry
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO device_migrations
         (device_id, user_id, migrated_at, decks_moved, cards_moved)
       VALUES (?, ?, ?, 0, 0)`
    ).bind(deviceId, userId, now).run();
    return c.json({ ok: true, decks_moved: 0, cards_moved: 0 });
  }
  const resolvedId = device.linked_to ?? deviceId;

  // ── Migrate decks ──────────────────────────────────────────────────────────
  // Load existing account deck names (to detect collisions)
  const existingDecks = await c.env.DB.prepare(
    `SELECT name FROM decks WHERE device_id = ?`
  ).bind(userId).all<{ name: string }>();
  const existingNames = new Set((existingDecks.results ?? []).map(r => r.name));

  const deviceDecks = await c.env.DB.prepare(
    `SELECT id, name, text, created_at, updated_at FROM decks WHERE device_id = ?`
  ).bind(resolvedId).all<{
    id: string; name: string; text: string; created_at: number; updated_at: number;
  }>();

  let decksMoved = 0;
  for (const deck of (deviceDecks.results ?? [])) {
    let name = deck.name;
    if (existingNames.has(name)) name = `${name} (this device)`;
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO decks (id, device_id, name, text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(deck.id, userId, name, deck.text, deck.created_at, deck.updated_at).run();
    decksMoved++;
  }

  // ── Migrate collection ─────────────────────────────────────────────────────
  const deviceCards = await c.env.DB.prepare(
    `SELECT card_name FROM cards_owned WHERE device_id = ?`
  ).bind(resolvedId).all<{ card_name: string }>();

  let cardsMoved = 0;
  for (const card of (deviceCards.results ?? [])) {
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO cards_owned (device_id, card_name, created_at) VALUES (?, ?, ?)`
    ).bind(userId, card.card_name, now).run();
    cardsMoved++;
  }

  // Mark migrated
  await c.env.DB.prepare(
    `INSERT OR REPLACE INTO device_migrations
       (device_id, user_id, migrated_at, decks_moved, cards_moved)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(deviceId, userId, now, decksMoved, cardsMoved).run();

  return c.json({ ok: true, decks_moved: decksMoved, cards_moved: cardsMoved });
});

// ── AI recommendations ────────────────────────────────────────────────────────

type DeckCard = { name: string; count: number };

/** Build the UNKNOWN-set candidate injection block for a query. */
async function buildCandidateBlock(
  db: D1Database,
  query: string,
  deckCards: DeckCard[],
  format: string,
): Promise<string> {
  // Fetch all UNKNOWN set codes for this model
  const probes = await db.prepare(
    `SELECT set_code FROM set_model_probes WHERE model_id = ? AND status = 'UNKNOWN'`
  ).bind(AI_MODEL).all<{ set_code: string }>();
  if (!probes.results?.length) return '';

  const setCodes = probes.results.map(r => r.set_code);

  // Determine deck color identity (for filtering)
  let colorFilter: Set<string> | null = null;
  if (deckCards.length > 0) {
    // Extract colors named in query (splash detection)
    const colorNames: Record<string, string> = {
      white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G',
    };
    const queriedColors = new Set<string>();
    for (const [name, code] of Object.entries(colorNames)) {
      if (query.toLowerCase().includes(name) || query.toLowerCase().includes(code)) {
        queriedColors.add(code);
      }
    }
    // Get deck color identity from cached cards for deck names
    const deckNames = deckCards.map(d => d.name);
    if (deckNames.length > 0) {
      const ph = deckNames.map(() => '?').join(',');
      const deckRows = await db.prepare(
        `SELECT color_identity FROM cards_cache WHERE name IN (${ph}) LIMIT 200`
      ).bind(...deckNames).all<{ color_identity: string }>();
      const deckColors = new Set<string>(['C']); // colorless always allowed
      for (const r of (deckRows.results ?? [])) {
        try {
          const ci = JSON.parse(r.color_identity) as string[];
          ci.forEach(c => deckColors.add(c));
        } catch { /* ignore */ }
      }
      queriedColors.forEach(c => deckColors.add(c));
      colorFilter = deckColors;
    }
  }

  // Build placeholders for set codes
  const setPh = setCodes.map(() => '?').join(',');
  // Exclude cards whose oracle name already appears in a KNOWN set — these
  // are reprints the model already knows (e.g. Innistrad Remastered,
  // Pioneer Masters). The subquery is fast in SQLite/D1 against the indexed
  // set_code + name columns.
  let sql = `
    SELECT cc.id, cc.name, cc.mana_cost, cc.type_line, cc.oracle_text,
           cc.color_identity, cc.legalities
    FROM cards_cache cc
    WHERE cc.set_code IN (${setPh})
    AND cc.name NOT IN (
      SELECT cc2.name FROM cards_cache cc2
      INNER JOIN set_model_probes smp ON cc2.set_code = smp.set_code
      WHERE smp.model_id = ? AND smp.status = 'KNOWN'
    )
  `;
  const bindings: (string | number)[] = [...setCodes, AI_MODEL];

  if (format && format !== 'any') {
    // legalities is JSON; filter via LIKE for performance (not exact, but fast enough)
    sql += ` AND cc.legalities LIKE ?`;
    bindings.push(`%"${format}":"legal"%`);
  }

  const rows = await db.prepare(sql).bind(...bindings).all<{
    id: string; name: string; mana_cost: string; type_line: string;
    oracle_text: string; color_identity: string; legalities: string;
  }>();

  let candidates = rows.results ?? [];

  // Filter by color identity if we have one
  if (colorFilter !== null) {
    const cf = colorFilter;
    candidates = candidates.filter(r => {
      try {
        const ci = JSON.parse(r.color_identity) as string[];
        return ci.every(c => cf.has(c));
      } catch { return true; }
    });
  }

  // Cap at 300 — rank by keyword overlap if above cap
  if (candidates.length > 300) {
    const qWords = new Set(query.toLowerCase().split(/\W+/).filter(w => w.length > 2));
    candidates = candidates
      .map(r => {
        const text = `${r.type_line ?? ''} ${r.oracle_text ?? ''}`.toLowerCase();
        let score = 0;
        qWords.forEach(w => { if (text.includes(w)) score++; });
        return { r, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 300)
      .map(({ r }) => r);
  }

  if (candidates.length === 0) return '';

  const lines = candidates.map(r =>
    `${r.name} ${r.mana_cost ?? ''} — ${r.type_line ?? ''}`
  );
  return `\nRecent cards you may not know (from sets released after your training cutoff):\n${lines.join('\n')}\n`;
}

/** Validate a generated deck against format rules; returns list of problem strings. */
async function validateDeckRules(
  db: D1Database,
  mainboard: Array<{ name: string; count: number }>,
  sideboard: Array<{ name: string; count: number }>,
  format: string,
): Promise<string[]> {
  const problems: string[] = [];
  const targetSize = (format === 'commander' || format === 'brawl') ? 100 : 60;
  const singleton  = format === 'commander' || format === 'brawl' || format === 'oathbreaker';
  const hasSide    = ['standard','pioneer','modern','legacy','vintage',
                      'explorer','historic','alchemy'].includes(format);

  const mainCount = mainboard.reduce((s, e) => s + e.count, 0);
  if (mainCount !== targetSize) {
    problems.push(`Mainboard has ${mainCount} cards; need exactly ${targetSize}.`);
  }

  for (const e of [...mainboard, ...sideboard]) {
    if (BASIC_LANDS.has(e.name)) continue;
    const max = singleton ? 1 : 4;
    if (e.count > max) problems.push(`${e.name}: ${e.count} copies (max ${max}).`);
  }

  if (hasSide) {
    const sideCount = sideboard.reduce((s, e) => s + e.count, 0);
    if (sideCount > SIDEBOARD_MAX) {
      problems.push(`Sideboard has ${sideCount} cards (max ${SIDEBOARD_MAX}).`);
    }
  }

  // Format legality via D1 card cache.
  // lookupCardLegalities handles multi-part card names (Rooms, split, adventure, DFC):
  // names with ' // ' match by exact name; names without ' // ' also try front-face LIKE.
  if (format && format !== 'any') {
    const allNames = [...mainboard, ...sideboard].map(e => e.name);
    if (allNames.length) {
      const legMap = await lookupCardLegalities(db, allNames);
      for (const [name, leg] of legMap) {
        const status = leg[format];
        if (status && status !== 'legal') {
          problems.push(`${name} is not legal in ${format}.`);
        }
      }
    }
  }

  return problems;
}

/**
 * Pick basic lands to backfill a deck to target size.
 * Distributes proportionally among existing basic land types in the deck;
 * falls back to Mountain if no basics are present.
 */
function pickBasicsToBackfill(
  mainboard: Array<{ name: string; count: number }>,
  needed: number,
): Array<{ name: string; count: number }> {
  if (needed <= 0) return [];

  const basicCounts: Record<string, number> = {};
  let totalBasics = 0;
  for (const e of mainboard) {
    if (BASIC_LANDS.has(e.name)) {
      basicCounts[e.name] = (basicCounts[e.name] ?? 0) + e.count;
      totalBasics += e.count;
    }
  }

  if (totalBasics > 0) {
    const result: Array<{ name: string; count: number }> = [];
    let remaining = needed;
    const entries = Object.entries(basicCounts);
    for (let i = 0; i < entries.length; i++) {
      const [land, cnt] = entries[i];
      const share = i === entries.length - 1
        ? remaining
        : Math.max(0, Math.round(needed * cnt / totalBasics));
      if (share > 0) result.push({ name: land, count: share });
      remaining -= share;
    }
    return result;
  }

  return [{ name: 'Mountain', count: needed }];
}

app.post('/api/ai/search', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Require auth
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI search' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) {
    return c.json({ error: 'account has no username' }, 400);
  }

  // 2. Check allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI search is coming soon for your account.' }, 403);
  }

  // Check unlimited flag — skips all caps when set
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Check global daily cap (KV)
  const dayKey = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({
      error: 'AI search is temporarily unavailable — daily limit reached. Try again tomorrow.',
    }, 429);
  }

  // 4. Check per-user monthly cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({
      error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.`,
    }, 429);
  }

  // 4b. Per-user daily search limit (10/day)
  const searchDayKey   = `ai:search:${username}:${currentDate()}`;
  const searchDayCount = parseInt((await c.env.AI_KV.get(searchDayKey)) ?? '0', 10);
  if (!isUnlimited && searchDayCount >= SEARCH_DAILY_LIMIT) {
    return c.json({
      error: `AI search limit reached (${SEARCH_DAILY_LIMIT}/day). Try again tomorrow.`,
    }, 429);
  }

  // 5. Parse request
  const body = await c.req.json() as {
    query?: unknown;
    deck?: unknown;
    format?: unknown;
  };
  const query = String(body.query ?? '').trim().slice(0, 500);
  if (!query) {
    return c.json({ error: 'query is required' }, 400);
  }

  // Validate deck entries
  const rawDeck = Array.isArray(body.deck) ? body.deck : [];
  const deck: DeckCard[] = rawDeck
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({ name: String(e.name ?? '').slice(0, 100), count: Math.max(1, parseInt(String(e.count ?? '1'), 10) || 1) }))
    .filter(e => e.name)
    .slice(0, 250);

  const format = String(body.format ?? '').trim().toLowerCase().slice(0, 20);

  // 6. Build candidate injection for UNKNOWN sets
  const candidateBlock = await buildCandidateBlock(c.env.DB, query, deck, format);

  // 7. Build system prompt and user message
  //
  // Quality note: the previous minimal prompt produced poor results on vague
  // or flavor-driven queries. This expanded prompt adds an MTG glossary and
  // explicit guidance for metaphor translation so the model maps natural
  // language to the correct mechanical effects.
  const systemPrompt =
    'You are a Magic: The Gathering card search assistant with expert knowledge of ' +
    'constructed formats, card mechanics, and competitive play.\n\n' +
    'The user describes cards they want. Return up to 20 real MTG cards that best ' +
    'match, ranked from most to least relevant.\n\n' +
    'MTG terminology guide:\n' +
    '- "cheap" / "low cost" = CMC 1-3\n' +
    '- "efficient" = high power for low mana cost\n' +
    '- "removal" / "answer" = destroy, exile, bounce, tap, or shrink effects\n' +
    '- "draw" / "card advantage" = spells or abilities that draw extra cards\n' +
    '- "ramp" / "mana acceleration" = produces extra mana or fetches lands ' +
    '(e.g. Llanowar Elves, Cultivate, Sol Ring)\n' +
    '- "counter" / "permission" = counterspells or stack interaction\n' +
    '- "wrath" / "sweeper" = mass removal that destroys or exiles multiple permanents\n' +
    '- "tutor" = searches your library for a card\n' +
    '- "flash" = can be cast at instant speed\n' +
    '- "evasion" = flying, trample, unblockable, etc.\n' +
    '- "finisher" / "win condition" = high-impact late-game threats\n' +
    '- "combo piece" = card that wins or generates advantage with specific synergy\n\n' +
    'If the query uses flavor language or metaphors (e.g. "sneaky one-drops", ' +
    '"something that punishes greedy mana bases", "value engine"), ' +
    'interpret it as the closest MTG mechanical equivalent and briefly note your ' +
    'interpretation in the overall reasoning.\n\n' +
    'Use exact Oracle card names. Only recommend cards that actually exist in ' +
    'Magic: The Gathering. Respect format legality. ' +
    'Each card must have a brief (1-2 sentence) reasoning why it fits.';

  let userMessage = query;
  if (deck.length > 0) {
    const deckSummary = deck.slice(0, 60).map(e => `${e.count}x ${e.name}`).join(', ');
    userMessage += `\n\nCurrent deck: ${deckSummary}`;
  }
  if (format) {
    userMessage += `\n\nFormat: ${format}`;
  }
  if (candidateBlock) {
    userMessage += candidateBlock;
  }

  // 8. Call Claude via gateway with structured JSON output (output_config.format.json_schema).
  // tool_choice type "tool"/"any" is not supported by claude-opus-5-5; structured outputs
  // are the correct approach for guaranteed JSON responses on this model.
  const recommendSchema = {
    type: 'object' as const,
    properties: {
      reasoning: {
        type: 'string' as const,
        description: 'Overall reasoning for the recommendations (2-4 sentences).',
      },
      cards: {
        type: 'array' as const,
        description: 'Up to 20 recommended cards.',
        items: {
          type: 'object' as const,
          properties: {
            name: { type: 'string' as const, description: 'Exact Oracle card name.' },
            reasoning: { type: 'string' as const, description: '1-2 sentence explanation.' },
          },
          required: ['name', 'reasoning'] as const,
          additionalProperties: false as const,
        },
      },
    },
    required: ['reasoning', 'cards'] as const,
    additionalProperties: false as const,
  };

  // claude-opus-5-5: adaptive thinking is always on; at medium effort (default)
  // it consumes all tokens in thinking before writing the response.
  // Use effort:"low" so the model skips thinking for this simple task.
  // max_tokens covers thinking + response; 4000 is safe even when some
  // thinking occurs at low effort.
  const aiPayload = {
    model: AI_MODEL,
    max_tokens: 4000,
    system: systemPrompt,
    output_config: {
      effort: 'low' as const,
      format: { type: 'json_schema' as const, schema: recommendSchema },
    },
    messages: [{ role: 'user', content: userMessage }],
  };

  let gatewayRes: Response;
  try {
    gatewayRes = await fetch(`${GATEWAY_BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${c.env.GATEWAY_TOKEN}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(aiPayload),
    });
  } catch (err) {
    console.error('[AI] gateway fetch failed:', err);
    return c.json({ error: 'AI is temporarily unavailable.' }, 502);
  }

  if (!gatewayRes.ok) {
    const errText = await gatewayRes.text().catch(() => '');
    console.error('[AI] gateway error', gatewayRes.status, errText);
    return c.json({ error: 'AI is temporarily unavailable. Please try again later.' }, 502);
  }

  let aiBody: {
    content?: Array<{
      type: string;
      text?: string;
    }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  try {
    aiBody = await gatewayRes.json();
  } catch {
    return c.json({ error: 'AI response was malformed.' }, 502);
  }

  // 9. Extract structured JSON result from text block
  const textBlock = aiBody.content?.find(b => b.type === 'text');
  if (!textBlock?.text) {
    console.error('[AI] no text block; content=', JSON.stringify(aiBody.content), 'stop_reason=', (aiBody as unknown as { stop_reason?: string }).stop_reason);
    return c.json({ error: 'AI could not generate recommendations. Try rephrasing.' }, 422);
  }

  let toolInput: { reasoning?: unknown; cards?: unknown };
  try {
    toolInput = JSON.parse(textBlock.text) as { reasoning?: unknown; cards?: unknown };
  } catch {
    return c.json({ error: 'AI response was malformed.' }, 502);
  }

  const reasoning = String(toolInput.reasoning ?? '').trim();
  const rawCards = Array.isArray(toolInput.cards) ? toolInput.cards : [];
  const cards = rawCards
    .filter((e): e is { name: unknown; reasoning: unknown } =>
      e && typeof e === 'object' && 'name' in e && 'reasoning' in e
    )
    .map(e => ({
      name: String(e.name ?? '').trim(),
      reasoning: String(e.reasoning ?? '').trim(),
    }))
    .filter(e => e.name && e.reasoning)
    .slice(0, 20);

  if (cards.length === 0) {
    return c.json({ error: 'AI could not find matching cards. Try rephrasing.' }, 422);
  }

  // 10. Compute cost and update usage
  const usage = aiBody.usage ?? {};
  const costUsd = computeCostUsd({
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
  });
  const nowMs = Date.now();

  // Update per-user monthly usage (upsert)
  await c.env.DB.prepare(`
    INSERT INTO ai_usage (username, month, input_tokens, output_tokens,
      cache_creation_input_tokens, cache_read_input_tokens,
      cost_usd, request_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(username, month) DO UPDATE SET
      input_tokens                = input_tokens + excluded.input_tokens,
      output_tokens               = output_tokens + excluded.output_tokens,
      cache_creation_input_tokens = cache_creation_input_tokens + excluded.cache_creation_input_tokens,
      cache_read_input_tokens     = cache_read_input_tokens + excluded.cache_read_input_tokens,
      cost_usd                    = cost_usd + excluded.cost_usd,
      request_count               = request_count + 1,
      updated_at                  = excluded.updated_at
  `).bind(
    username, month,
    usage.input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.cache_creation_input_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
    costUsd, nowMs,
  ).run();

  // Update global daily cap in KV (best-effort; skip for unlimited users)
  const newDayTotal = dayTotal + costUsd;
  if (!isUnlimited) {
    await c.env.AI_KV.put(dayKey, String(newDayTotal), { expirationTtl: 86400 * 2 });
  }

  // Increment per-user daily search counter
  await c.env.AI_KV.put(searchDayKey, String(searchDayCount + 1), { expirationTtl: 86400 * 2 });

  // Fetch updated monthly usage for the response
  const updatedUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();

  return c.json({
    reasoning,
    cards,
    usage: {
      cost_usd_this_request: Math.round(costUsd * 1_000_000) / 1_000_000,
      cost_usd_this_month:   Math.round((updatedUsage?.cost_usd ?? costUsd) * 1_000_000) / 1_000_000,
      monthly_limit_usd:     isUnlimited ? null : MONTHLY_LIMIT_USD,
      requests_this_month:   updatedUsage?.request_count ?? 1,
      searches_today:        searchDayCount + 1,
      search_daily_limit:    isUnlimited ? null : SEARCH_DAILY_LIMIT,
      ai_unlimited:          isUnlimited,
    },
  });
});

// ── AI usage (current user) ───────────────────────────────────────────────────

app.get('/api/ai/usage', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'not authenticated' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) {
    return c.json({ error: 'account has no username' }, 400);
  }

  const month = currentMonth();
  const row = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();

  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();

  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  return c.json({
    username,
    month,
    cost_usd_this_month: Math.round((row?.cost_usd ?? 0) * 1_000_000) / 1_000_000,
    monthly_limit_usd:   isUnlimited ? null : MONTHLY_LIMIT_USD,
    requests_this_month: row?.request_count ?? 0,
    ai_enabled:          !!allowed,
    ai_unlimited:        isUnlimited,
  });
});

// ── AI chat ───────────────────────────────────────────────────────────────────

type ChatMessage = { role: 'user' | 'assistant'; content: string };
type DeckOp = {
  op: 'add' | 'remove' | 'move_to_sideboard' | 'set_count';
  name: string;
  quantity: number;
  to_sideboard: boolean;
  from_sideboard: boolean;
};

app.post('/api/ai/chat', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI chat' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) {
    return c.json({ error: 'account has no username' }, 400);
  }

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI chat is coming soon for your account.' }, 403);
  }

  // Check unlimited flag — skips all caps when set
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({
      error: 'AI chat is temporarily unavailable — daily limit reached. Try again tomorrow.',
    }, 429);
  }

  // 4. Per-user monthly cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({
      error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.`,
    }, 429);
  }

  // 5. Parse body
  const body = await c.req.json() as {
    messages?: unknown;
    deck?: { main?: unknown; sideboard?: unknown };
    format?: unknown;
    summary?: unknown;
  };

  // Validate messages — must end with a user turn, max 20 messages
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const messages: ChatMessage[] = rawMessages
    .filter((m): m is { role: unknown; content: unknown } =>
      m != null && typeof m === 'object' && 'role' in m && 'content' in m)
    .map(m => ({
      role: String(m.role) === 'assistant' ? 'assistant' as const : 'user' as const,
      content: String(m.content ?? '').slice(0, 2000),
    }))
    .filter(m => m.content)
    .slice(-20);

  if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
    return c.json({ error: 'messages must end with a user message' }, 400);
  }

  // Parse deck
  const rawMain = Array.isArray(body.deck?.main) ? body.deck!.main as unknown[] : [];
  const main: DeckCard[] = rawMain
    .filter((e): e is { name: unknown; count: unknown } =>
      e != null && typeof e === 'object' && 'name' in e)
    .map(e => ({
      name: String((e as { name: unknown }).name ?? '').slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 250);

  const rawSide = Array.isArray(body.deck?.sideboard) ? body.deck!.sideboard as unknown[] : [];
  const sideboard: DeckCard[] = rawSide
    .filter((e): e is { name: unknown; count: unknown } =>
      e != null && typeof e === 'object' && 'name' in e)
    .map(e => ({
      name: String((e as { name: unknown }).name ?? '').slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 15);

  const format = String(body.format ?? '').trim().toLowerCase().slice(0, 20);
  const historySummary = body.summary ? String(body.summary).slice(0, 500) : '';

  // 6. Build candidate injection from last user message
  const lastUserMsg = messages[messages.length - 1].content;
  const allDeckCards = [...main, ...sideboard];
  const candidateBlock = await buildCandidateBlock(c.env.DB, lastUserMsg, allDeckCards, format);

  // 7. Build system prompt
  const deckLines: string[] = [];
  if (main.length > 0) {
    const total = main.reduce((s, e) => s + e.count, 0);
    deckLines.push(`Mainboard (${total} cards): ${main.slice(0, 60).map(e => `${e.count}x ${e.name}`).join(', ')}`);
  }
  if (sideboard.length > 0) {
    const total = sideboard.reduce((s, e) => s + e.count, 0);
    deckLines.push(`Sideboard (${total} cards): ${sideboard.map(e => `${e.count}x ${e.name}`).join(', ')}`);
  }

  const systemParts = [
    'You are a Magic: The Gathering deck-building assistant.',
    'Help the user build and improve their deck through conversation.',
    '',
    'You can:',
    '- Answer questions about cards, strategy, rules, or the deck.',
    '- Recommend cards (cards array): suggest cards for the user to browse as a widget. These do NOT mutate the deck.',
    '- Modify the deck (deck_ops array): add, remove, move, or set counts of cards.',
    '  ONLY use deck_ops when the user explicitly asks you to change the deck in this exact turn.',
    '  If the user only asks for suggestions, questions, or analysis — leave deck_ops empty.',
    '',
    'deck_ops operations:',
    '  add: add cards (to_sideboard: false = main, true = sideboard)',
    '  remove: remove copies (from_sideboard: false = main, true = sideboard)',
    '  move_to_sideboard: move copies from mainboard to sideboard',
    '  set_count: set the exact count of a card',
    '',
    'Use exact Oracle card names. Respect format legality.',
  ];
  if (deckLines.length > 0) systemParts.push('', 'Current deck:', ...deckLines);
  if (format) systemParts.push('', `Format: ${format}`);
  if (candidateBlock) systemParts.push(candidateBlock);
  const systemPrompt = systemParts.join('\n');

  // 8. Build API messages — prepend summary as a system note if present
  const apiMessages: ChatMessage[] = historySummary
    ? [
        {
          role: 'user' as const,
          content: `[Context from earlier in this conversation: ${historySummary}]`,
        },
        { role: 'assistant' as const, content: 'Understood.' },
        ...messages,
      ]
    : messages;

  // 9. Structured output schema
  const chatSchema = {
    type: 'object' as const,
    properties: {
      text: {
        type: 'string' as const,
        description: 'Your conversational response.',
      },
      deck_ops: {
        type: 'array' as const,
        description: 'Deck mutations — only when the user asked for changes this turn. Leave empty otherwise.',
        items: {
          type: 'object' as const,
          properties: {
            op:            { type: 'string'  as const, enum: ['add', 'remove', 'move_to_sideboard', 'set_count'] as const },
            name:          { type: 'string'  as const, description: 'Exact Oracle card name.' },
            quantity:      { type: 'integer' as const },
            to_sideboard:  { type: 'boolean' as const },
            from_sideboard:{ type: 'boolean' as const },
          },
          required: ['op', 'name', 'quantity'] as const,
          additionalProperties: false as const,
        },
      },
      cards: {
        type: 'array' as const,
        description: 'Card recommendations widget (do not mutate the deck).',
        items: {
          type: 'object' as const,
          properties: {
            name:      { type: 'string' as const, description: 'Exact Oracle card name.' },
            reasoning: { type: 'string' as const, description: '1-2 sentence explanation.' },
          },
          required: ['name', 'reasoning'] as const,
          additionalProperties: false as const,
        },
      },
    },
    required: ['text'] as const,
    additionalProperties: false as const,
  };

  // 10. Call gateway
  const aiPayload = {
    model: AI_MODEL,
    max_tokens: 4000,
    system: systemPrompt,
    output_config: {
      effort: 'low' as const,
      format: { type: 'json_schema' as const, schema: chatSchema },
    },
    messages: apiMessages,
  };

  let gatewayRes: Response;
  try {
    gatewayRes = await fetch(`${GATEWAY_BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${c.env.GATEWAY_TOKEN}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(aiPayload),
    });
  } catch (err) {
    console.error('[AI chat] gateway fetch failed:', err);
    return c.json({ error: 'AI is temporarily unavailable.' }, 502);
  }

  if (!gatewayRes.ok) {
    const errText = await gatewayRes.text().catch(() => '');
    console.error('[AI chat] gateway error', gatewayRes.status, errText);
    return c.json({ error: 'AI is temporarily unavailable. Please try again later.' }, 502);
  }

  let aiBody: {
    content?: Array<{ type: string; text?: string }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  try {
    aiBody = await gatewayRes.json();
  } catch {
    return c.json({ error: 'AI response was malformed.' }, 502);
  }

  const textBlock = aiBody.content?.find(b => b.type === 'text');
  if (!textBlock?.text) {
    return c.json({ error: 'AI could not generate a response. Try rephrasing.' }, 422);
  }

  let parsed: { text?: unknown; deck_ops?: unknown; cards?: unknown };
  try {
    parsed = JSON.parse(textBlock.text) as typeof parsed;
  } catch {
    // Fallback: treat raw text as the response text
    parsed = { text: textBlock.text };
  }

  const responseText = String(parsed.text ?? '').trim();
  if (!responseText) {
    return c.json({ error: 'AI could not generate a response. Try rephrasing.' }, 422);
  }

  // Validate deck_ops
  const rawDeckOps = Array.isArray(parsed.deck_ops) ? parsed.deck_ops : [];
  const validOps = new Set(['add', 'remove', 'move_to_sideboard', 'set_count']);
  const deckOps: DeckOp[] = rawDeckOps
    .filter((op): op is { op: unknown; name: unknown; quantity: unknown } =>
      op != null && typeof op === 'object' && 'op' in op && 'name' in op && 'quantity' in op)
    .map(op => ({
      op: validOps.has(String(op.op)) ? String(op.op) as DeckOp['op'] : 'add',
      name: String(op.name ?? '').trim(),
      quantity: Math.max(0, Math.min(4, parseInt(String(op.quantity ?? '1'), 10) || 1)),
      to_sideboard:   Boolean((op as { to_sideboard?: unknown }).to_sideboard),
      from_sideboard: Boolean((op as { from_sideboard?: unknown }).from_sideboard),
    }))
    .filter(op => op.name)
    .slice(0, 20);

  // Validate cards
  const rawCards = Array.isArray(parsed.cards) ? parsed.cards : [];
  let cards = rawCards
    .filter((item): item is { name: unknown; reasoning: unknown } =>
      item != null && typeof item === 'object' && 'name' in item && 'reasoning' in item)
    .map(item => ({
      name:      String(item.name ?? '').trim(),
      reasoning: String(item.reasoning ?? '').trim(),
    }))
    .filter(item => item.name)
    .slice(0, 20);

  // 10b. Server-side legality filtering (primary gate for card recommendations
  //      and add ops). Only runs when the client sent a non-empty format and the
  //      format is not 'any'. Cards/ops that fail are stripped here; the client
  //      shows a notice from the hidden_cards field in the response.
  let hiddenCards: Array<{ name: string; reasoning: string }> = [];
  let filteredDeckOps = deckOps;

  if (format && format !== 'any') {
    // Check card recommendations
    if (cards.length > 0) {
      const legalityMap = await lookupCardLegalities(c.env.DB, cards.map(c => c.name));
      const legal: typeof cards = [];
      const hidden: typeof cards = [];
      for (const card of cards) {
        const leg = legalityMap.get(card.name);
        // If card is not in cache, pass it through (don't block unknown cards)
        if (!leg) { legal.push(card); continue; }
        const status = leg[format];
        if (status === 'legal' || status === 'restricted') {
          legal.push(card);
        } else {
          hidden.push(card);
        }
      }
      cards = legal;
      hiddenCards = hidden;
    }

    // Check deck ops: refuse 'add' ops for illegal cards
    if (deckOps.length > 0) {
      const addOps = deckOps.filter(op => op.op === 'add' || op.op === 'set_count');
      if (addOps.length > 0) {
        const addOpLegalityMap = await lookupCardLegalities(
          c.env.DB, addOps.map(op => op.name),
        );
        const legalOpNames = new Set<string>();
        for (const op of addOps) {
          const leg = addOpLegalityMap.get(op.name);
          if (!leg) { legalOpNames.add(op.name); continue; } // unknown: pass through
          const status = leg[format];
          if (status === 'legal' || status === 'restricted') legalOpNames.add(op.name);
        }
        filteredDeckOps = deckOps.filter(op => {
          if (op.op === 'add' || op.op === 'set_count') {
            return legalOpNames.has(op.name);
          }
          return true; // remove / move ops: always keep
        });
      }
    }
  }

  // 11. Track usage
  const usage = aiBody.usage ?? {};
  const costUsd = computeCostUsd({
    input_tokens:                usage.input_tokens ?? 0,
    output_tokens:               usage.output_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     usage.cache_read_input_tokens ?? 0,
  });
  const nowMs = Date.now();

  await c.env.DB.prepare(`
    INSERT INTO ai_usage (username, month, input_tokens, output_tokens,
      cache_creation_input_tokens, cache_read_input_tokens,
      cost_usd, request_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(username, month) DO UPDATE SET
      input_tokens                = input_tokens + excluded.input_tokens,
      output_tokens               = output_tokens + excluded.output_tokens,
      cache_creation_input_tokens = cache_creation_input_tokens + excluded.cache_creation_input_tokens,
      cache_read_input_tokens     = cache_read_input_tokens + excluded.cache_read_input_tokens,
      cost_usd                    = cost_usd + excluded.cost_usd,
      request_count               = request_count + 1,
      updated_at                  = excluded.updated_at
  `).bind(
    username, month,
    usage.input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.cache_creation_input_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
    costUsd, nowMs,
  ).run();

  const newDayTotal = dayTotal + costUsd;
  if (!isUnlimited) {
    await c.env.AI_KV.put(dayKey, String(newDayTotal), { expirationTtl: 86400 * 2 });
  }

  const updatedUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();

  console.log(`[AI chat] user=${username} tokens_in=${usage.input_tokens} tokens_out=${usage.output_tokens} cost_usd=${costUsd.toFixed(6)}`);

  return c.json({
    text: responseText,
    deck_ops: filteredDeckOps,
    cards,
    hidden_cards: hiddenCards,
    usage: {
      cost_usd_this_request: Math.round(costUsd * 1_000_000) / 1_000_000,
      cost_usd_this_month:   Math.round((updatedUsage?.cost_usd ?? 0) * 1_000_000) / 1_000_000,
      monthly_limit_usd:     isUnlimited ? null : MONTHLY_LIMIT_USD,
      requests_this_month:   updatedUsage?.request_count ?? 1,
      ai_enabled:            true,
      ai_unlimited:          isUnlimited,
    },
  });
});

// ── AI chat history ───────────────────────────────────────────────────────────

app.get('/api/ai/chat-history/:deck_id', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'not authenticated' }, 401);

  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  const deckId = c.req.param('deck_id').slice(0, 128);

  // If deck_id is a UUID, verify this deck belongs to the signed-in user.
  const owned = await verifyDeckOwnership(c.env.DB, session.user.id, deckId);
  if (!owned) return c.json({ error: 'deck not found' }, 404);

  const row = await c.env.DB.prepare(
    `SELECT messages, summary FROM ai_chat_history WHERE username = ? AND deck_id = ?`
  ).bind(username, deckId).first<{ messages: string; summary: string | null }>();

  if (!row) return c.json({ messages: [], summary: null });

  try {
    return c.json({ messages: JSON.parse(row.messages), summary: row.summary ?? null });
  } catch {
    return c.json({ messages: [], summary: null });
  }
});

app.put('/api/ai/chat-history/:deck_id', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'not authenticated' }, 401);

  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  const deckId = c.req.param('deck_id').slice(0, 128);

  // If deck_id is a UUID, verify this deck belongs to the signed-in user.
  const owned = await verifyDeckOwnership(c.env.DB, session.user.id, deckId);
  if (!owned) return c.json({ error: 'deck not found' }, 404);

  const body = await c.req.json() as { messages?: unknown; summary?: unknown };

  const messages = Array.isArray(body.messages)
    ? body.messages.slice(-20).filter((m): m is { role: unknown; content: unknown } =>
        m != null && typeof m === 'object')
    : [];
  const summary = body.summary ? String(body.summary).slice(0, 500) : null;
  const nowMs = Date.now();

  await c.env.DB.prepare(`
    INSERT INTO ai_chat_history (username, deck_id, messages, summary, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(username, deck_id) DO UPDATE SET
      messages   = excluded.messages,
      summary    = excluded.summary,
      updated_at = excluded.updated_at
  `).bind(username, deckId, JSON.stringify(messages), summary, nowMs).run();

  return c.json({ ok: true });
});

app.delete('/api/ai/chat-history/:deck_id', async (c) => {
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'not authenticated' }, 401);

  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  const deckId = c.req.param('deck_id').slice(0, 128);

  // If deck_id is a UUID, verify this deck belongs to the signed-in user.
  const owned = await verifyDeckOwnership(c.env.DB, session.user.id, deckId);
  if (!owned) return c.json({ error: 'deck not found' }, 404);

  await c.env.DB.prepare(
    `DELETE FROM ai_chat_history WHERE username = ? AND deck_id = ?`
  ).bind(username, deckId).run();

  return c.json({ ok: true });
});

// ── AI deck generation ────────────────────────────────────────────────────────

type GenDeckCard   = { name: string; count: number; role: string };
type SideDeckCard  = { name: string; count: number; reason: string };
type GenDeckResult = {
  name:      string;
  archetype: string;
  strategy:  string;
  mainboard: GenDeckCard[];
  sideboard: SideDeckCard[];
  key_cards: string[];
};

/**
 * Persist AI usage tokens to D1 and global KV cap. Returns updated monthly cost.
 * Pass skipGlobalCap=true for ai_unlimited users so their spending does not
 * consume the shared daily budget for other users.
 */
async function recordAiUsage(
  db: D1Database,
  kv: KVNamespace,
  username: string,
  tokens: AiUsageTokens,
  existingDayTotal: number,
  skipGlobalCap = false,
): Promise<number> {
  const month = currentMonth();
  const costUsd = computeCostUsd(tokens);
  const nowMs   = Date.now();

  await db.prepare(`
    INSERT INTO ai_usage (username, month, input_tokens, output_tokens,
      cache_creation_input_tokens, cache_read_input_tokens,
      cost_usd, request_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(username, month) DO UPDATE SET
      input_tokens                = input_tokens + excluded.input_tokens,
      output_tokens               = output_tokens + excluded.output_tokens,
      cache_creation_input_tokens = cache_creation_input_tokens + excluded.cache_creation_input_tokens,
      cache_read_input_tokens     = cache_read_input_tokens + excluded.cache_read_input_tokens,
      cost_usd                    = cost_usd + excluded.cost_usd,
      request_count               = request_count + 1,
      updated_at                  = excluded.updated_at
  `).bind(
    username, month,
    tokens.input_tokens, tokens.output_tokens,
    tokens.cache_creation_input_tokens, tokens.cache_read_input_tokens,
    costUsd, nowMs,
  ).run();

  const dayKey = `ai:daily:${currentDate()}`;
  if (!skipGlobalCap) {
    await kv.put(dayKey, String(existingDayTotal + costUsd), { expirationTtl: 86400 * 2 });
  }

  return costUsd;
}

app.post('/api/ai/generate-deck', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in to use AI deck generation' }, 401);
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) return c.json({ error: 'AI deck generation is coming soon for your account.' }, 403);

  // Check unlimited flag — skips all caps when set
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ error: 'AI is temporarily unavailable — daily limit reached. Try again tomorrow.' }, 429);
  }

  // 4. Per-user monthly cap
  const month     = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.` }, 429);
  }

  // 5. Per-user daily deck-gen limit
  const deckGenKey   = `ai:deck-gen:${username}:${currentDate()}`;
  const deckGenCount = parseInt((await c.env.AI_KV.get(deckGenKey)) ?? '0', 10);
  if (!isUnlimited && deckGenCount >= DECK_GEN_DAILY_LIMIT) {
    return c.json({ error: `Deck generation limit reached (${DECK_GEN_DAILY_LIMIT}/day). Try again tomorrow.` }, 429);
  }

  // 6. Parse request
  const body = await c.req.json() as {
    description?: unknown;
    format?: unknown;
    must_include?: unknown;
  };
  const description = String(body.description ?? '').trim().slice(0, 500);
  if (!description) return c.json({ error: 'description is required' }, 400);
  const format     = String(body.format ?? 'standard').trim().toLowerCase().slice(0, 20);
  const mustInc    = Array.isArray(body.must_include)
    ? (body.must_include as unknown[]).map(n => String(n).trim()).filter(Boolean).slice(0, 10)
    : [];

  const targetSize = (format === 'commander' || format === 'brawl') ? 100 : 60;
  const singleton  = format === 'commander' || format === 'brawl' || format === 'oathbreaker';
  const hasSide    = ['standard','pioneer','modern','legacy','vintage',
                      'explorer','historic','alchemy'].includes(format);

  // 7. Candidate injection for UNKNOWN sets
  const candidateBlock = await buildCandidateBlock(c.env.DB, description, [], format);

  // 8. Schema + prompts
  const deckCardSchema = {
    type: 'object' as const,
    properties: {
      name:  { type: 'string' as const, description: 'Exact Oracle card name.' },
      count: { type: 'number' as const, description: 'Integer number of copies.' },
      role:  { type: 'string' as const, description: '1-2 sentence role in the deck.' },
    },
    required: ['name', 'count', 'role'] as const,
    additionalProperties: false as const,
  };
  const sideCardSchema = {
    type: 'object' as const,
    properties: {
      name:   { type: 'string' as const },
      count:  { type: 'number' as const },
      reason: { type: 'string' as const, description: '1 sentence.' },
    },
    required: ['name', 'count', 'reason'] as const,
    additionalProperties: false as const,
  };
  const genDeckSchema = {
    type: 'object' as const,
    properties: {
      name:      { type: 'string' as const, description: 'Deck name (3-5 words).' },
      archetype: { type: 'string' as const, description: 'Archetype label (e.g. "Mono-Red Aggro").' },
      strategy:  { type: 'string' as const, description: 'Strategy overview (2-4 sentences).' },
      mainboard: { type: 'array' as const,
                   description: `Exactly ${targetSize} total cards across all entries.`,
                   items: deckCardSchema },
      sideboard: { type: 'array' as const,
                   description: hasSide ? 'Up to 15 sideboard cards.' : 'Empty array for this format.',
                   items: sideCardSchema },
      key_cards: { type: 'array' as const,
                   description: 'Up to 5 key card names.',
                   items: { type: 'string' as const } },
    },
    required: ['name', 'archetype', 'strategy', 'mainboard', 'sideboard', 'key_cards'] as const,
    additionalProperties: false as const,
  };

  const systemPrompt =
    'You are a Magic: The Gathering deck-building expert. ' +
    `Build a complete, legal, synergized deck for the format: ${format}. ` +
    `Total mainboard cards: exactly ${targetSize}${singleton
      ? ' (singleton format — max 1 copy of each non-basic card)'
      : ' (max 4 copies of each non-basic card)'}. ` +
    `Use only cards that are legal in ${format}. Use exact Oracle card names.`;

  let userMsg = `Build a ${format} deck: ${description}`;
  if (mustInc.length) userMsg += `\nMust include: ${mustInc.join(', ')}`;
  if (candidateBlock) userMsg += candidateBlock;

  // 9. First AI call
  let totalTokens = zeroTokens();
  const { result: firstResult, tokens: tokens1 } =
    await callGatewayStructured<GenDeckResult>(
      c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, genDeckSchema, 7000,
    );
  totalTokens = addTokens(totalTokens, tokens1);

  if (!firstResult?.mainboard?.length) {
    await recordAiUsage(c.env.DB, c.env.AI_KV, username, totalTokens, dayTotal);
    return c.json({ error: 'AI could not generate a deck. Try rephrasing.' }, 422);
  }

  // Normalize counts to integers
  const normalize = (cards: GenDeckCard[]): GenDeckCard[] =>
    cards.map(e => ({ ...e, count: Math.max(1, Math.floor(Number(e.count) || 1)) }));
  const normalizeSide = (cards: SideDeckCard[]): SideDeckCard[] =>
    cards.map(e => ({ ...e, count: Math.max(1, Math.floor(Number(e.count) || 1)) }));

  let mainboard = normalize(Array.isArray(firstResult.mainboard) ? firstResult.mainboard : []);
  let sideboard = normalizeSide(Array.isArray(firstResult.sideboard) ? firstResult.sideboard : []);
  let deckName  = String(firstResult.name  ?? description.slice(0, 60)).trim();
  let strategy  = String(firstResult.strategy ?? '').trim();
  let archetype = String(firstResult.archetype ?? '').trim();
  let keyCards  = Array.isArray(firstResult.key_cards)
    ? firstResult.key_cards.map(k => String(k)).filter(Boolean)
    : [];

  // 10. Validate
  let problems = await validateDeckRules(c.env.DB, mainboard, sideboard, format);

  // 11. One retry if problems exist
  if (problems.length > 0) {
    const retryMsg = userMsg +
      `\n\nYour previous attempt had these problems:\n${problems.map(p => `- ${p}`).join('\n')}` +
      `\nPlease return a corrected deck that fixes all problems.`;

    const { result: retryResult, tokens: tokens2 } =
      await callGatewayStructured<GenDeckResult>(
        c.env.GATEWAY_TOKEN!, systemPrompt, retryMsg, genDeckSchema, 7000,
      );
    totalTokens = addTokens(totalTokens, tokens2);

    if (retryResult?.mainboard?.length) {
      mainboard = normalize(Array.isArray(retryResult.mainboard) ? retryResult.mainboard : mainboard);
      sideboard = normalizeSide(Array.isArray(retryResult.sideboard) ? retryResult.sideboard : sideboard);
      deckName  = String(retryResult.name ?? deckName).trim() || deckName;
      strategy  = String(retryResult.strategy ?? strategy).trim() || strategy;
      archetype = String(retryResult.archetype ?? archetype).trim() || archetype;
      keyCards  = Array.isArray(retryResult.key_cards)
        ? retryResult.key_cards.map(k => String(k)).filter(Boolean)
        : keyCards;
      problems = await validateDeckRules(c.env.DB, mainboard, sideboard, format);
    }
  }

  // 12. Post-retry repair: drop illegal cards, enforce copy limits, backfill with lands
  const changes: string[] = [];

  // Drop cards with too many copies (clamp to max)
  const maxCopies = singleton ? 1 : 4;
  for (const e of mainboard) {
    if (!BASIC_LANDS.has(e.name) && e.count > maxCopies) {
      changes.push(`${e.name}: reduced to ${maxCopies} copies.`);
      e.count = maxCopies;
    }
  }
  for (const e of sideboard) {
    if (!BASIC_LANDS.has(e.name) && e.count > maxCopies) {
      e.count = maxCopies;
    }
  }

  // Drop format-illegal cards (from D1 known-illegal set).
  // Uses lookupCardLegalities which handles multi-part card names (Rooms, split,
  // adventure, DFC) — both exact name and front-face LIKE lookup.
  if (format && format !== 'any') {
    const mainNames = mainboard.map(e => e.name);
    if (mainNames.length) {
      const legMap = await lookupCardLegalities(c.env.DB, mainNames);
      const illegalNames = new Set<string>();
      for (const [name, leg] of legMap) {
        if (leg[format] && leg[format] !== 'legal') illegalNames.add(name);
      }
      if (illegalNames.size > 0) {
        changes.push(`Dropped illegal cards: ${[...illegalNames].join(', ')}.`);
        // Match by both exact name and front-face alias stored in legMap
        mainboard = mainboard.filter(e =>
          !illegalNames.has(e.name) && !illegalNames.has(frontFaceName(e.name))
        );
      }
    }
    // Drop illegal sideboard cards
    const sideNames = sideboard.map(e => e.name);
    if (sideNames.length) {
      const sideLegMap = await lookupCardLegalities(c.env.DB, sideNames);
      const illegalSide = new Set<string>();
      for (const [name, leg] of sideLegMap) {
        if (leg[format] && leg[format] !== 'legal') illegalSide.add(name);
      }
      if (illegalSide.size > 0) {
        sideboard = sideboard.filter(e =>
          !illegalSide.has(e.name) && !illegalSide.has(frontFaceName(e.name))
        );
      }
    }
  }

  // Clamp sideboard to max 15
  if (hasSide) {
    let sideCount = sideboard.reduce((s, e) => s + e.count, 0);
    while (sideCount > SIDEBOARD_MAX && sideboard.length > 0) {
      const last = sideboard[sideboard.length - 1];
      const over = sideCount - SIDEBOARD_MAX;
      if (last.count <= over) { sideboard.pop(); sideCount -= last.count; }
      else { last.count -= over; sideCount = SIDEBOARD_MAX; }
    }
  }

  // Backfill mainboard with basic lands to reach target size
  const mainCount = mainboard.reduce((s, e) => s + e.count, 0);
  const deficit   = targetSize - mainCount;
  if (deficit > 0) {
    changes.push(`Added ${deficit} basic land${deficit !== 1 ? 's' : ''} to reach ${targetSize} cards.`);
    const fills = pickBasicsToBackfill(mainboard, deficit);
    for (const fill of fills) {
      const existing = mainboard.find(e => e.name === fill.name);
      if (existing) existing.count += fill.count;
      else mainboard.push({ name: fill.name, count: fill.count, role: 'Mana source.' });
    }
  } else if (deficit < 0) {
    // Over target — trim from the end (non-basics first)
    let excess = -deficit;
    // Try trimming non-basics first (reduce smallest-count non-basics)
    const nonBasics = mainboard.filter(e => !BASIC_LANDS.has(e.name));
    for (const e of [...nonBasics].sort((a, b) => a.count - b.count)) {
      if (excess <= 0) break;
      const trim = Math.min(e.count - 1, excess);
      if (trim > 0) { e.count -= trim; excess -= trim; }
    }
    // If still over, trim basics
    if (excess > 0) {
      const basics = mainboard.filter(e => BASIC_LANDS.has(e.name));
      for (const e of [...basics].sort((a, b) => b.count - a.count)) {
        if (excess <= 0) break;
        const trim = Math.min(e.count - 1, excess);
        if (trim > 0) { e.count -= trim; excess -= trim; }
      }
    }
    mainboard = mainboard.filter(e => e.count > 0);
    if (excess !== 0) changes.push('Trimmed deck to target size.');
  }

  // 13. Record usage + deck-gen count
  const costUsd = await recordAiUsage(
    c.env.DB, c.env.AI_KV, username, totalTokens, dayTotal, isUnlimited,
  );
  await c.env.AI_KV.put(deckGenKey, String(deckGenCount + 1), { expirationTtl: 86400 * 2 });

  // 14. Fetch updated monthly usage for response
  const updatedUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();

  console.log(
    `[AI deck-gen] user=${username} format=${format} ` +
    `input=${totalTokens.input_tokens} output=${totalTokens.output_tokens} ` +
    `cost=$${costUsd.toFixed(6)} changes=${changes.length}`,
  );

  return c.json({
    name: deckName,
    archetype,
    strategy,
    mainboard,
    sideboard,
    key_cards: keyCards,
    changes,
    usage: {
      cost_usd_this_request: Math.round(costUsd * 1_000_000) / 1_000_000,
      cost_usd_this_month:   Math.round((updatedUsage?.cost_usd ?? costUsd) * 1_000_000) / 1_000_000,
      monthly_limit_usd:     isUnlimited ? null : MONTHLY_LIMIT_USD,
      requests_this_month:   updatedUsage?.request_count ?? 1,
      ai_unlimited:          isUnlimited,
    },
  });
});

// ── AI archetype detection ────────────────────────────────────────────────────

type ArchetypeResult = {
  archetype:  string;
  macro_role: string;
  summary:    string;
  key_cards:  string[];
};

app.post('/api/ai/archetype', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ archetype: null }, 200);
  }

  // 1. Auth (no allowlist required; signed-out users silently get nothing)
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ archetype: null }, 401);
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ archetype: null }, 401);

  // Check unlimited flag — skips all caps when set
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 2. Check monthly budget (over-budget users silently get nothing)
  const month     = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ archetype: null }, 200);
  }

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ archetype: null }, 200);
  }

  // 4. Parse request
  const body = await c.req.json() as {
    deck?: unknown;
    format?: unknown;
  };
  const rawDeck = Array.isArray(body.deck) ? body.deck : [];
  const deck: Array<{ name: string; count: number }> = rawDeck
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({
      name:  String((e as { name?: unknown }).name  ?? '').trim().slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 150);

  if (deck.reduce((s, e) => s + e.count, 0) < 40) return c.json({ archetype: null }, 200);
  const format = String(body.format ?? '').trim().toLowerCase().slice(0, 20);

  // 5. Compute deck hash and check D1 cache
  const hash    = mainboardHash(deck);
  const cached  = await c.env.DB.prepare(
    `SELECT archetype, macro_role, summary, key_cards FROM ai_archetype_cache WHERE deck_hash = ?`
  ).bind(hash).first<{ archetype: string; macro_role: string; summary: string; key_cards: string }>();

  if (cached) {
    // Cache hit — free, no budget deduction
    let keyCards: string[] = [];
    try { keyCards = JSON.parse(cached.key_cards) as string[]; } catch { /* skip */ }
    return c.json({
      archetype:  cached.archetype,
      macro_role: cached.macro_role,
      summary:    cached.summary,
      key_cards:  keyCards,
    });
  }

  // 6. Cache miss — call AI
  const archetypeSchema = {
    type: 'object' as const,
    properties: {
      archetype:  { type: 'string' as const, description: 'Short archetype name (e.g. "Mono-Red Aggro").' },
      macro_role: { type: 'string' as const,
                    description: 'One of: aggro, midrange, control, combo, ramp, tempo.' },
      summary:    { type: 'string' as const, description: 'Strategy summary (1-2 sentences).' },
      key_cards:  { type: 'array' as const,
                    description: 'Up to 5 key card names.',
                    items: { type: 'string' as const } },
    },
    required: ['archetype', 'macro_role', 'summary', 'key_cards'] as const,
    additionalProperties: false as const,
  };

  const systemPrompt =
    'You are a Magic: The Gathering deck analyst. ' +
    'Analyze the deck list and return the archetype, macro role, strategy summary, and key cards.';

  const deckLines = deck.slice(0, 100).map(e => `${e.count} ${e.name}`).join('\n');
  const userMsg = `Analyze this${format ? ` ${format}` : ''} deck:\n\nMainboard:\n${deckLines}`;

  const { result, tokens } = await callGatewayStructured<ArchetypeResult>(
    c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, archetypeSchema, 2500,
  );

  if (!result?.archetype) {
    return c.json({ archetype: null }, 200);
  }

  const keyCards = Array.isArray(result.key_cards)
    ? result.key_cards.map(k => String(k)).filter(Boolean).slice(0, 5)
    : [];

  // 7. Insert to D1 cache
  try {
    await c.env.DB.prepare(`
      INSERT OR REPLACE INTO ai_archetype_cache
        (deck_hash, archetype, macro_role, summary, key_cards, format, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(hash, result.archetype, result.macro_role ?? '', result.summary ?? '',
      JSON.stringify(keyCards), format, Date.now()).run();
  } catch (insertErr: unknown) {
    // Log but don't fail — returning the result is more important than caching
    console.error('[archetype cache insert]', String(insertErr));
  }

  // 8. Record usage
  const aiTokens: AiUsageTokens = {
    input_tokens:                tokens.input_tokens                ?? 0,
    output_tokens:               tokens.output_tokens               ?? 0,
    cache_creation_input_tokens: tokens.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     tokens.cache_read_input_tokens     ?? 0,
  };
  await recordAiUsage(c.env.DB, c.env.AI_KV, username, aiTokens, dayTotal, isUnlimited);

  console.log(
    `[AI archetype] user=${username} hash=${hash} ` +
    `input=${aiTokens.input_tokens} output=${aiTokens.output_tokens}`,
  );

  return c.json({
    archetype:  result.archetype,
    macro_role: result.macro_role ?? '',
    summary:    result.summary    ?? '',
    key_cards:  keyCards,
  });
});

// ── AI explain (card in deck context) ────────────────────────────────────────

app.post('/api/ai/explain', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI explain' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI features are coming soon for your account.' }, 403);
  }

  // Check unlimited flag — skips all caps when set
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ error: 'AI is temporarily unavailable — daily limit reached. Try again tomorrow.' }, 429);
  }

  // 4. Monthly per-user cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.` }, 429);
  }

  // 5. Per-user daily explain limit
  const explainDayKey   = `ai:explain:${username}:${currentDate()}`;
  const explainDayCount = parseInt((await c.env.AI_KV.get(explainDayKey)) ?? '0', 10);
  if (!isUnlimited && explainDayCount >= EXPLAIN_DAILY_LIMIT) {
    return c.json({ error: `Explain limit reached (${EXPLAIN_DAILY_LIMIT}/day). Try again tomorrow.` }, 429);
  }

  // 6. Parse request
  const body = await c.req.json() as {
    card_name?: unknown;
    deck?:      unknown;
    archetype?: unknown;
  };
  const cardName = String(body.card_name ?? '').trim().slice(0, 100);
  if (!cardName) return c.json({ error: 'card_name is required' }, 400);

  const rawDeck = Array.isArray(body.deck) ? body.deck : [];
  const deck: Array<{ name: string; count: number }> = rawDeck
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({
      name:  String((e as { name?: unknown }).name  ?? '').trim().slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 100);

  const archetype = String(body.archetype ?? '').trim().slice(0, 80);

  // 7. Build prompt
  const systemPrompt =
    'You are a Magic: The Gathering expert. Explain a specific card\'s role in ' +
    'a deck concisely. Focus on what the card does mechanically, why it fits ' +
    'the deck\'s strategy, and when to play it. 2-3 sentences maximum. ' +
    'Be specific and practical, not generic.';

  let userMsg = `Card: ${cardName}`;
  if (archetype) {
    userMsg += `\nDeck archetype: ${archetype}`;
  }
  if (deck.length > 0) {
    const deckSummary = deck.slice(0, 60).map(e => `${e.count}x ${e.name}`).join(', ');
    userMsg += `\nDeck: ${deckSummary}`;
  }
  userMsg += '\n\nExplain this card\'s role in this deck in 2-3 sentences.';

  // 8. Call AI
  const explainSchema = {
    type: 'object' as const,
    properties: {
      explanation: { type: 'string' as const, description: 'Card role explanation (2-3 sentences).' },
    },
    required: ['explanation'] as const,
    additionalProperties: false as const,
  };

  const { result, tokens } = await callGatewayStructured<{ explanation: string }>(
    c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, explainSchema, 300,
  );

  if (!result?.explanation) {
    return c.json({ error: 'AI did not return an explanation. Try again.' }, 500);
  }

  // 9. Record usage
  const aiTokens: AiUsageTokens = {
    input_tokens:                tokens.input_tokens                ?? 0,
    output_tokens:               tokens.output_tokens               ?? 0,
    cache_creation_input_tokens: tokens.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     tokens.cache_read_input_tokens     ?? 0,
  };
  await recordAiUsage(c.env.DB, c.env.AI_KV, username, aiTokens, dayTotal, isUnlimited);

  // Increment daily explain counter
  await c.env.AI_KV.put(explainDayKey, String(explainDayCount + 1), { expirationTtl: 86400 * 2 });

  console.log(
    `[AI explain] user=${username} card="${cardName}" ` +
    `input=${aiTokens.input_tokens} output=${aiTokens.output_tokens}`,
  );

  return c.json({ explanation: result.explanation });
});

// ── AI: Sideboard guide ───────────────────────────────────────────────────────
//
// POST /api/ai/sideboard
// Given the user's deck, sideboard, format, and opponent's pasted Arena list,
// returns structured bring-in / sit-out recommendations with reasons.
// Rate-limited: global daily cap + monthly per-user cap + 5/day per user.

type SideboardCard = { name: string; count: number };

interface SideboardGuideResult {
  bring_in: Array<{ name: string; reason: string }>;
  sit_out:  Array<{ name: string; reason: string }>;
  notes:    string;
}

app.post('/api/ai/sideboard', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI sideboard guide' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI features are coming soon for your account.' }, 403);
  }

  // Check unlimited flag
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ error: 'AI is temporarily unavailable — daily limit reached. Try again tomorrow.' }, 429);
  }

  // 4. Monthly per-user cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.` }, 429);
  }

  // 5. Per-user daily sideboard limit
  const sbDayKey   = `ai:sideboard:${username}:${currentDate()}`;
  const sbDayCount = parseInt((await c.env.AI_KV.get(sbDayKey)) ?? '0', 10);
  if (!isUnlimited && sbDayCount >= SIDEBOARD_DAILY_LIMIT) {
    return c.json({ error: `Sideboard guide limit reached (${SIDEBOARD_DAILY_LIMIT}/day). Try again tomorrow.` }, 429);
  }

  // 6. Parse request
  const body = await c.req.json() as {
    deck?:          unknown;
    sideboard?:     unknown;
    opponent_list?: unknown;
    archetype?:     unknown;
    format?:        unknown;
  };

  const rawDeck = Array.isArray(body.deck) ? body.deck : [];
  const deck: SideboardCard[] = rawDeck
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({
      name:  String((e as { name?: unknown }).name  ?? '').trim().slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 100);

  const rawSideboard = Array.isArray(body.sideboard) ? body.sideboard : [];
  const sideboard: SideboardCard[] = rawSideboard
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({
      name:  String((e as { name?: unknown }).name  ?? '').trim().slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, SIDEBOARD_MAX);

  if (sideboard.length === 0) {
    return c.json({ error: 'sideboard is empty — add sideboard cards before using the guide' }, 400);
  }

  const opponentListRaw = String(body.opponent_list ?? '').trim().slice(0, 3000);
  if (!opponentListRaw) {
    return c.json({ error: 'opponent_list is required' }, 400);
  }

  const archetype = String(body.archetype ?? '').trim().slice(0, 80);
  const format    = String(body.format    ?? '').trim().slice(0, 40);

  // 7. Build prompt
  const systemPrompt =
    'You are a Magic: The Gathering sideboarding expert. ' +
    'Given a player\'s maindeck, sideboard, and their opponent\'s decklist, ' +
    'produce a precise sideboard guide. ' +
    'List which sideboard cards to bring in and which maindeck cards to cut, ' +
    'with a one-sentence reason for each. ' +
    'Only recommend cards that are actually in the provided sideboard. ' +
    'Only cut cards that are actually in the provided maindeck. ' +
    'Keep each reason under 15 words. ' +
    'Finish with 1-2 sentence matchup notes covering the key game plan.';

  const deckSummary  = deck.slice(0, 60).map(e => `${e.count}x ${e.name}`).join(', ');
  const sbSummary    = sideboard.map(e => `${e.count}x ${e.name}`).join(', ');
  let userMsg = '';
  if (archetype) userMsg += `Your archetype: ${archetype}\n`;
  if (format)    userMsg += `Format: ${format}\n`;
  userMsg += `Your maindeck: ${deckSummary}\n`;
  userMsg += `Your sideboard: ${sbSummary}\n`;
  userMsg += `Opponent's list:\n${opponentListRaw}\n\n`;
  userMsg += 'Produce a sideboard guide for this matchup.';

  // 8. Schema
  const sideboardSchema = {
    type: 'object' as const,
    properties: {
      bring_in: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            name:   { type: 'string' as const, description: 'Sideboard card name to bring in.' },
            reason: { type: 'string' as const, description: 'One-sentence reason (≤15 words).' },
          },
          required: ['name', 'reason'] as const,
          additionalProperties: false as const,
        },
      },
      sit_out: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            name:   { type: 'string' as const, description: 'Maindeck card name to cut.' },
            reason: { type: 'string' as const, description: 'One-sentence reason (≤15 words).' },
          },
          required: ['name', 'reason'] as const,
          additionalProperties: false as const,
        },
      },
      notes: { type: 'string' as const, description: 'Matchup notes (1-2 sentences).' },
    },
    required: ['bring_in', 'sit_out', 'notes'] as const,
    additionalProperties: false as const,
  };

  // 9. Call AI
  const { result, tokens } = await callGatewayStructured<SideboardGuideResult>(
    c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, sideboardSchema, 600,
  );

  if (!result || !Array.isArray(result.bring_in) || !Array.isArray(result.sit_out)) {
    return c.json({ error: 'AI did not return a sideboard guide. Try again.' }, 500);
  }

  // 10. Record usage
  const aiTokens: AiUsageTokens = {
    input_tokens:                tokens.input_tokens                ?? 0,
    output_tokens:               tokens.output_tokens               ?? 0,
    cache_creation_input_tokens: tokens.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     tokens.cache_read_input_tokens     ?? 0,
  };
  await recordAiUsage(c.env.DB, c.env.AI_KV, username, aiTokens, dayTotal, isUnlimited);

  // Increment daily sideboard counter
  await c.env.AI_KV.put(sbDayKey, String(sbDayCount + 1), { expirationTtl: 86400 * 2 });

  console.log(
    `[AI sideboard] user=${username} deck=${deck.length} sb=${sideboard.length} ` +
    `input=${aiTokens.input_tokens} output=${aiTokens.output_tokens}`,
  );

  return c.json({
    bring_in: result.bring_in,
    sit_out:  result.sit_out,
    notes:    result.notes ?? '',
  });
});

// ── AI: Upgrade path ─────────────────────────────────────────────────────────
//
// POST /api/ai/upgrade
// Given the user's deck, format, and optional budget ceiling, returns a list of
// card-for-card upgrades ranked by value (most impactful per dollar first).
// Rate-limited: global daily cap + monthly per-user cap + 3/day per user.

interface UpgradeResult {
  upgrades: Array<{ out: string; in: string; price_delta_usd: number; reason: string }>;
  notes: string;
}

app.post('/api/ai/upgrade', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI upgrade path' }, 401);
  }
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI features are coming soon for your account.' }, 403);
  }

  // Check unlimited flag
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ error: 'AI is temporarily unavailable — daily limit reached. Try again tomorrow.' }, 429);
  }

  // 4. Monthly per-user cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.` }, 429);
  }

  // 5. Per-user daily upgrade limit
  const upgradeDayKey   = `ai:upgrade:${username}:${currentDate()}`;
  const upgradeDayCount = parseInt((await c.env.AI_KV.get(upgradeDayKey)) ?? '0', 10);
  if (!isUnlimited && upgradeDayCount >= UPGRADE_DAILY_LIMIT) {
    return c.json({ error: `Upgrade path limit reached (${UPGRADE_DAILY_LIMIT}/day). Try again tomorrow.` }, 429);
  }

  // 6. Parse request
  const body = await c.req.json() as {
    deck?:       unknown;
    format?:     unknown;
    archetype?:  unknown;
    budget_usd?: unknown;
  };

  const rawDeck = Array.isArray(body.deck) ? body.deck : [];
  const deck: SideboardCard[] = rawDeck
    .filter((e): e is { name: unknown; count: unknown } => e && typeof e === 'object')
    .map(e => ({
      name:  String((e as { name?: unknown }).name  ?? '').trim().slice(0, 100),
      count: Math.max(1, parseInt(String((e as { count?: unknown }).count ?? '1'), 10) || 1),
    }))
    .filter(e => e.name)
    .slice(0, 100);

  if (deck.length === 0) {
    return c.json({ error: 'deck is empty' }, 400);
  }

  const format    = String(body.format    ?? '').trim().slice(0, 40);
  const archetype = String(body.archetype ?? '').trim().slice(0, 80);
  const budgetUsd = typeof body.budget_usd === 'number' && body.budget_usd > 0
    ? body.budget_usd : 0;

  // 7. Build prompt
  const systemPrompt =
    'You are a Magic: The Gathering deck optimization expert. ' +
    'Analyze the provided deck and suggest card-for-card upgrades ranked by competitive value per dollar spent. ' +
    'Each upgrade replaces exactly one card in the deck with a strictly better option. ' +
    'Rank upgrades from best value (highest competitive gain per dollar) to lowest. ' +
    'Approximate prices are based on typical TCGplayer market prices. ' +
    'Use exact Oracle card names only. Respect the deck\'s color identity and format legality. ' +
    'Keep each reason under 15 words.';

  const deckSummary = deck.slice(0, 60).map(e => `${e.count}x ${e.name}`).join(', ');
  let userMsg = '';
  if (archetype) userMsg += `Archetype: ${archetype}\n`;
  if (format)    userMsg += `Format: ${format}\n`;
  userMsg += `Deck: ${deckSummary}\n`;
  if (budgetUsd > 0) userMsg += `Total upgrade budget: ~$${budgetUsd}\n`;
  userMsg += 'Suggest 5–8 card-for-card upgrades ranked by value (best value first).';

  // 8. Schema
  const upgradeSchema = {
    type: 'object' as const,
    properties: {
      upgrades: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            out:            { type: 'string'  as const, description: 'Exact name of the card to remove from deck.' },
            in:             { type: 'string'  as const, description: 'Exact name of the card to add.' },
            price_delta_usd:{ type: 'number'  as const, description: 'Approximate additional cost in USD (can be negative if cheaper).' },
            reason:         { type: 'string'  as const, description: 'One-sentence reason (≤15 words).' },
          },
          required: ['out', 'in', 'price_delta_usd', 'reason'] as const,
          additionalProperties: false as const,
        },
      },
      notes: { type: 'string' as const, description: 'Overall upgrade strategy (1–2 sentences).' },
    },
    required: ['upgrades', 'notes'] as const,
    additionalProperties: false as const,
  };

  // 9. Call AI
  const { result, tokens } = await callGatewayStructured<UpgradeResult>(
    c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, upgradeSchema, 800,
  );

  if (!result || !Array.isArray(result.upgrades)) {
    return c.json({ error: 'AI did not return upgrade suggestions. Try again.' }, 500);
  }

  // 10. Record usage
  const aiTokens: AiUsageTokens = {
    input_tokens:                tokens.input_tokens                ?? 0,
    output_tokens:               tokens.output_tokens               ?? 0,
    cache_creation_input_tokens: tokens.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     tokens.cache_read_input_tokens     ?? 0,
  };
  await recordAiUsage(c.env.DB, c.env.AI_KV, username, aiTokens, dayTotal, isUnlimited);

  // Increment daily upgrade counter
  await c.env.AI_KV.put(upgradeDayKey, String(upgradeDayCount + 1), { expirationTtl: 86400 * 2 });

  console.log(
    `[AI upgrade] user=${username} deck=${deck.length} ` +
    `input=${aiTokens.input_tokens} output=${aiTokens.output_tokens}`,
  );

  return c.json({
    upgrades: result.upgrades,
    notes:    result.notes ?? '',
  });
});

// ── AI: Deck Coach ────────────────────────────────────────────────────────────
//
// POST /api/ai/coach
// Given the user's saved deck and their recorded match history, returns
// personalised coaching advice: matchup-specific card adjustments and
// general strategic tips.  Requires ≥3 recorded games across all matchups.
// Rate-limited: global daily cap + monthly per-user cap + 2/day per user.

interface CoachMatchupAdvice {
  opponent:    string;
  win_rate:    number;   // 0–100
  assessment:  string;   // "favorable" | "unfavorable" | "even"
  suggestions: string[]; // 2–3 specific tips
}

interface CoachResult {
  summary:         string;
  matchup_advice:  CoachMatchupAdvice[];
  general_tips:    string[];
}

app.post('/api/ai/coach', async (c) => {
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'AI unavailable: gateway not configured' }, 503);
  }

  // 1. Auth
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) {
    return c.json({ error: 'sign in to use AI coach' }, 401);
  }
  const userId  = session.user.id;
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // 2. Allowlist
  const allowed = await c.env.DB.prepare(
    `SELECT 1 FROM ai_allowlist WHERE username = ?`
  ).bind(username).first();
  if (!allowed) {
    return c.json({ error: 'AI features are coming soon for your account.' }, 403);
  }

  // Check unlimited flag
  const isUnlimited = await getUserAiUnlimited(c.env.DB, username);

  // 3. Global daily cap
  const dayKey   = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (!isUnlimited && dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({ error: 'AI is temporarily unavailable — daily limit reached. Try again tomorrow.' }, 429);
  }

  // 4. Monthly per-user cap
  const month     = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number }>();
  if (!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({ error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.` }, 429);
  }

  // 5. Per-user daily coach limit
  const coachDayKey   = `ai:coach:${username}:${currentDate()}`;
  const coachDayCount = parseInt((await c.env.AI_KV.get(coachDayKey)) ?? '0', 10);
  if (!isUnlimited && coachDayCount >= COACH_DAILY_LIMIT) {
    return c.json({ error: `Deck coach limit reached (${COACH_DAILY_LIMIT}/day). Try again tomorrow.` }, 429);
  }

  // 6. Parse request
  const body = await c.req.json() as {
    deck_id?: unknown;
    format?:  unknown;
  };
  const deckId = String(body.deck_id ?? '').trim();
  const format = String(body.format  ?? '').trim().slice(0, 40);

  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);

  // 7. Fetch deck from D1
  const deckRow = await c.env.DB.prepare(
    `SELECT decklist FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, userId).first<{ decklist: string }>();
  if (!deckRow) return c.json({ error: 'deck not found' }, 404);

  // 8. Fetch matchup stats from D1
  const matchupRows = await c.env.DB.prepare(
    `SELECT dmr.opponent_archetype, dmr.outcome, COUNT(*) AS n
       FROM deck_match_result dmr
       JOIN deck_commit dc ON dc.id = dmr.commit_id
      WHERE dc.deck_id = ? AND dmr.author_id = ?
      GROUP BY dmr.opponent_archetype, dmr.outcome`
  ).bind(deckId, userId).all<{
    opponent_archetype: string | null; outcome: string; n: number;
  }>();

  // Aggregate into {opponent -> {wins, losses, draws}}
  const byOpponent: Record<string, { wins: number; losses: number; draws: number }> = {};
  for (const row of (matchupRows.results ?? [])) {
    const key = row.opponent_archetype ?? 'Unknown';
    if (!byOpponent[key]) byOpponent[key] = { wins: 0, losses: 0, draws: 0 };
    if (row.outcome === 'win')  byOpponent[key].wins  += row.n;
    if (row.outcome === 'loss') byOpponent[key].losses += row.n;
    if (row.outcome === 'draw') byOpponent[key].draws += row.n;
  }

  const matchups = Object.entries(byOpponent).map(([opponent, agg]) => ({
    opponent,
    wins:   agg.wins,
    losses: agg.losses,
    draws:  agg.draws,
    total:  agg.wins + agg.losses + agg.draws,
    win_rate: agg.wins + agg.losses + agg.draws > 0
      ? Math.round(100 * agg.wins / (agg.wins + agg.losses + agg.draws))
      : 0,
  })).sort((a, b) => b.total - a.total);

  const totalGames = matchups.reduce((acc, m) => acc + m.total, 0);
  if (totalGames < 3) {
    return c.json({ error: 'Record at least 3 games to unlock AI coaching.' }, 422);
  }

  // 9. Build prompt
  const deckLines = deckRow.decklist
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 80)
    .join('\n');

  const matchupSummary = matchups.map(m =>
    `${m.opponent}: ${m.wins}W/${m.losses}L/${m.draws}D (${m.win_rate}% WR, ${m.total} games)`
  ).join('\n');

  const systemPrompt =
    'You are a Magic: The Gathering deck coach. ' +
    'Given a player\'s deck and their recorded match results, provide actionable coaching advice. ' +
    'Be specific: name cards they should consider adding or removing for each difficult matchup. ' +
    'Use exact Oracle card names. Keep suggestions practical for the stated format. ' +
    'Each suggestion should be under 20 words. Be direct and honest about weaknesses.';

  let userMsg = '';
  if (format) userMsg += `Format: ${format}\n`;
  userMsg += `\nDeck:\n${deckLines}\n\nMatch history:\n${matchupSummary}\n\n`;
  userMsg += 'Provide coaching for each matchup (especially losing ones) and 2–3 general tips.';

  // 10. Schema
  const coachSchema = {
    type: 'object' as const,
    properties: {
      summary: {
        type: 'string' as const,
        description: 'Overall assessment of the deck\'s performance (2–3 sentences).',
      },
      matchup_advice: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            opponent:    { type: 'string'  as const, description: 'Opponent archetype name.' },
            win_rate:    { type: 'number'  as const, description: 'Win rate 0–100.' },
            assessment:  { type: 'string'  as const, description: '"favorable", "unfavorable", or "even".' },
            suggestions: {
              type: 'array' as const,
              items: { type: 'string' as const, description: 'Specific tip or card swap (≤20 words).' },
              description: '2–3 specific suggestions for this matchup.',
            },
          },
          required: ['opponent', 'win_rate', 'assessment', 'suggestions'] as const,
          additionalProperties: false as const,
        },
      },
      general_tips: {
        type: 'array' as const,
        items: { type: 'string' as const, description: 'General deck improvement tip (≤20 words).' },
        description: '2–3 general tips not tied to a specific matchup.',
      },
    },
    required: ['summary', 'matchup_advice', 'general_tips'] as const,
    additionalProperties: false as const,
  };

  // 11. Call AI
  const { result, tokens } = await callGatewayStructured<CoachResult>(
    c.env.GATEWAY_TOKEN!, systemPrompt, userMsg, coachSchema, 1000,
  );

  if (!result || !Array.isArray(result.matchup_advice)) {
    return c.json({ error: 'AI did not return coaching advice. Try again.' }, 500);
  }

  // 12. Record usage
  const aiTokens: AiUsageTokens = {
    input_tokens:                tokens.input_tokens                ?? 0,
    output_tokens:               tokens.output_tokens               ?? 0,
    cache_creation_input_tokens: tokens.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens:     tokens.cache_read_input_tokens     ?? 0,
  };
  await recordAiUsage(c.env.DB, c.env.AI_KV, username, aiTokens, dayTotal, isUnlimited);
  await c.env.AI_KV.put(coachDayKey, String(coachDayCount + 1), { expirationTtl: 86400 * 2 });

  console.log(
    `[AI coach] user=${username} deck=${deckId} games=${totalGames} ` +
    `input=${aiTokens.input_tokens} output=${aiTokens.output_tokens}`,
  );

  return c.json({
    summary:        result.summary ?? '',
    matchup_advice: result.matchup_advice,
    general_tips:   result.general_tips ?? [],
  });
});

// ── Admin: allowlist management ───────────────────────────────────────────────

function requireAdmin(env: Env, req: Request): boolean {
  if (!env.ADMIN_SECRET) return false;
  const auth = req.headers.get('Authorization') ?? '';
  return auth === `Bearer ${env.ADMIN_SECRET}`;
}

app.get('/api/admin/ai-allowlist', async (c) => {
  if (!requireAdmin(c.env, c.req.raw)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const rows = await c.env.DB.prepare(
    `SELECT username, added_at FROM ai_allowlist ORDER BY added_at DESC`
  ).all<{ username: string; added_at: number }>();
  return c.json({ allowlist: rows.results });
});

app.post('/api/admin/ai-allowlist', async (c) => {
  if (!requireAdmin(c.env, c.req.raw)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const body = await c.req.json() as { username?: unknown; action?: unknown };
  const username = String(body.username ?? '').trim().toLowerCase();
  const action   = String(body.action   ?? 'add').trim();
  if (!username) return c.json({ error: 'username required' }, 400);
  if (action !== 'add' && action !== 'remove') {
    return c.json({ error: 'action must be "add" or "remove"' }, 400);
  }

  if (action === 'add') {
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO ai_allowlist (username, added_at) VALUES (?, ?)`
    ).bind(username, Date.now()).run();
    return c.json({ ok: true, action: 'added', username });
  } else {
    await c.env.DB.prepare(
      `DELETE FROM ai_allowlist WHERE username = ?`
    ).bind(username).run();
    return c.json({ ok: true, action: 'removed', username });
  }
});

// ── Admin: on-demand card cache sync + set probes ────────────────────────────

// POST /api/admin/sync
// Triggers runCardCacheSync (all eligible sets from last 24 months) then
// runSetProbes for the AI model.  Runs synchronously inside the Worker —
// Workers have a 30s CPU limit for free tier but 15 min for paid; this call
// may time out on first run with many sets.  On timeout the Worker will have
// partially synced; re-call until D1 cards_cache is populated.
app.post('/api/admin/sync', async (c) => {
  if (!requireAdmin(c.env, c.req.raw)) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const results: {
    cardCacheSync: string;
    setProbes: string;
  } = { cardCacheSync: 'pending', setProbes: 'pending' };

  try {
    // First run: sync all uncached sets from last 24 months, newest first.
    // MAX_SETS_PER_CRON (3) is for cron only; here we pass a high limit.
    await runCardCacheSync(c.env.DB, { maxSets: 999, monthsBack: 24 });
    results.cardCacheSync = 'ok';
  } catch (err) {
    results.cardCacheSync = `error: ${String(err)}`;
  }

  if (c.env.GATEWAY_TOKEN) {
    try {
      await runSetProbes(c.env.DB, c.env.GATEWAY_TOKEN);
      results.setProbes = 'ok';
    } catch (err) {
      results.setProbes = `error: ${String(err)}`;
    }
  } else {
    results.setProbes = 'skipped: GATEWAY_TOKEN not set';
  }

  return c.json(results);
});

// POST /api/admin/ai-probe
// Admin-only. Makes one test AI call and returns the raw gateway response.
// Used to diagnose structured-output field names and gateway behavior.
app.post('/api/admin/ai-probe', async (c) => {
  if (!requireAdmin(c.env, c.req.raw)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  if (!c.env.GATEWAY_TOKEN) {
    return c.json({ error: 'GATEWAY_TOKEN not set' }, 503);
  }
  const payload = {
    model: AI_MODEL,
    max_tokens: 100,
    output_config: { format: { type: 'json_schema' as const, schema: {
      type: 'object' as const,
      properties: { answer: { type: 'string' as const } },
      required: ['answer'] as const,
      additionalProperties: false as const,
    }}},
    messages: [{ role: 'user', content: 'Reply with a JSON object with key "answer" and value "pong".' }],
  };
  const res = await fetch(`${GATEWAY_BASE}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${c.env.GATEWAY_TOKEN}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  return c.json({ status: res.status, body });
});

// GET /api/admin/sync-dry-run
// Returns what runCardCacheSync would sync without actually writing.
// Admin-only. Used to diagnose why D1 is empty after a sync "ok".
app.get('/api/admin/sync-dry-run', async (c) => {
  if (!requireAdmin(c.env, c.req.raw)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const monthsBack = 24;
  const maxSets = 999;
  const setsRes = await scryfallFetch(`${SCRYFALL_BASE}/sets`);
  if (!setsRes.ok) {
    return c.json({ error: `Scryfall /sets failed: ${setsRes.status}` }, 502);
  }
  const setsBody = await setsRes.json() as {
    data: Array<{ code: string; set_type: string; name: string; released_at: string; card_count: number }>;
  };
  const eligible = setsBody.data.filter(s => CACHEABLE_SET_TYPES.has(s.set_type));

  const setCodes = eligible.map(s => s.code);
  let cachedCodes = new Set<string>();
  if (setCodes.length > 0) {
    // Chunk to stay under D1's 100-param limit
    for (let i = 0; i < setCodes.length; i += 90) {
      const chunk = setCodes.slice(i, i + 90);
      const ph = chunk.map(() => '?').join(',');
      const cached = await c.env.DB.prepare(
        `SELECT DISTINCT set_code FROM cards_cache WHERE set_code IN (${ph})`
      ).bind(...chunk).all<{ set_code: string }>();
      (cached.results ?? []).forEach(r => cachedCodes.add(r.set_code));
    }
  }

  const cutoffDate = monthsBack > 0
    ? new Date(Date.now() - monthsBack * 30.5 * 24 * 3600 * 1000).toISOString().slice(0, 10)
    : null;

  const toSync = eligible
    .filter(s => !cachedCodes.has(s.code))
    .filter(s => cutoffDate === null || s.released_at >= cutoffDate)
    .sort((a, b) => b.released_at.localeCompare(a.released_at))
    .slice(0, maxSets);

  return c.json({
    eligible_total: eligible.length,
    already_cached: cachedCodes.size,
    cutoff_date: cutoffDate,
    to_sync_count: toSync.length,
    to_sync_sets: toSync.map(s => ({ code: s.code, name: s.name, released_at: s.released_at })),
  });
});

// ── Meta decklists (public) ───────────────────────────────────────────────────

// GET /api/meta/decklists
// Returns the most recent Standard meta decklists stored by spellscape-meta.
// Public endpoint — no auth required.
// Query params:
//   limit   — max decklists to return (default 30, max 100)
//   offset  — pagination offset (default 0)
app.get('/api/meta/decklists', async (c) => {
  const limitRaw  = parseInt(c.req.query('limit')  ?? '30', 10);
  const offsetRaw = parseInt(c.req.query('offset') ?? '0',  10);
  const limit  = Math.min(isNaN(limitRaw)  ? 30 : limitRaw,  100);
  const offset = isNaN(offsetRaw) ? 0 : Math.max(0, offsetRaw);

  // Get the most recent snapshot id
  const snap = await c.env.DB.prepare(
    `SELECT id, source_url, fetched_at FROM meta_snapshots ORDER BY fetched_at DESC LIMIT 1`
  ).first<{ id: string; source_url: string; fetched_at: number }>();

  if (!snap) {
    return c.json({ snapshot: null, decklists: [], total: 0 });
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, name, text FROM meta_decklists WHERE snapshot_id = ? ORDER BY rowid LIMIT ? OFFSET ?`
  ).bind(snap.id, limit, offset).all<{ id: string; name: string; text: string }>();

  const countRow = await c.env.DB.prepare(
    `SELECT COUNT(*) as n FROM meta_decklists WHERE snapshot_id = ?`
  ).bind(snap.id).first<{ n: number }>();

  return c.json({
    snapshot: { id: snap.id, source_url: snap.source_url, fetched_at: snap.fetched_at },
    decklists: rows.results,
    total: countRow?.n ?? 0,
  });
});

// GET /api/meta/archetypes
// Clusters the most recent meta decklists into archetypes by card-overlap
// similarity. No auth required.
//
// Algorithm (greedy Jaccard clustering):
//   1. Build a global "mana-base exclusion" set: cards appearing as 4-of in
//      ≥30% of all decklists (these are dual lands / mana fixers, not spells).
//   2. For each deck, build a fingerprint = set of non-land, non-mana-base
//      cards with ≥ 3 copies (the distinctive spells of the archetype).
//   3. For each deck (in row order), join the first cluster whose centroid
//      fingerprint shares ≥ CLUSTER_OVERLAP cards; else new cluster.
//   4. Name each cluster by its most-common non-land cards (top 3 by freq).
//   5. Return clusters sorted by size desc with share %, archetype name, and
//      a sample decklist.
app.get('/api/meta/archetypes', async (c) => {
  const CLUSTER_OVERLAP     = 2;    // min shared spell cards to join a cluster
  const NAME_CARDS          = 3;    // top-N cards used to name the archetype
  const LAND_FREQ_THRESHOLD = 0.15; // card appears as 4-of in ≥15% of decks → mana base
  const BASIC_LANDS         = new Set([
    'Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes',
  ]);
  // Shock lands, fast lands, and other common dual lands by name
  const KNOWN_DUAL_LANDS    = new Set([
    // Ravnica shock lands
    'Blood Crypt', 'Steam Vents', 'Hallowed Fountain', 'Godless Shrine',
    'Stomping Ground', 'Temple Garden', 'Watery Grave', 'Overgrown Tomb',
    'Sacred Foundry', 'Breeding Pool',
    // Kaladesh fast lands
    'Spirebluff Canal', 'Concealed Courtyard', 'Inspiring Vantage',
    'Botanical Sanctum', 'Blooming Marsh', 'Choked Estuary', 'Harnessed Lightning',
    'Inventors Fair', 'Aether Hub',
    // Common utility lands
    'Fabled Passage', 'Cavern of Souls', 'Secluded Courtyard',
    'Haunted Ridge', 'Sundown Pass', 'Shipwreck Marsh', 'Rockfall Vale',
    'Deathcap Glade', 'Dreamroot Cascade', 'Stormcarved Coast',
    // Bloomburrow (BLB) utility lands
    'Fountainport',
    // Any name ending in "Verge" is a Standard slow dual land (MKM onward)
  ]);

  // Helpers ----------------------------------------------------------------

  /**
   * Parse all mainboard cards (qty, name) from Arena deck text.
   * Returns a Map<name, totalQty>.
   */
  function parseMainCounts(text: string): Map<string, number> {
    const counts = new Map<string, number>();
    let inMain = false;
    for (const raw of text.split('\n')) {
      const t = raw.trim();
      if (!t) continue;
      const up = t.toUpperCase();
      if (up === 'DECK' || up === 'MAIN') { inMain = true; continue; }
      if (up === 'SIDEBOARD' || up === 'COMMANDER' || up === 'COMPANION') {
        inMain = false;
        continue;
      }
      if (!inMain) continue;
      const m = t.match(/^(\d+)\s+(.+?)(?:\s+\([A-Za-z0-9]+\))?$/);
      if (!m) continue;
      const qty  = parseInt(m[1], 10);
      const name = m[2].trim();
      counts.set(name, (counts.get(name) ?? 0) + qty);
    }
    return counts;
  }

  /** Return true if a card name matches a known land pattern. */
  function isLandByName(name: string): boolean {
    if (BASIC_LANDS.has(name)) return true;
    if (KNOWN_DUAL_LANDS.has(name)) return true;
    // All "slow land" dual lands in Standard (MKM onward) end with "Verge"
    if (name.endsWith('Verge')) return true;
    // Academy / Castle / other famous utility lands
    if (name.startsWith('Castle ')) return true;
    return false;
  }

  /**
   * Build the "mana-base exclusion" set for a snapshot's decklist corpus.
   * Excludes:
   *   1. Cards matching known land name patterns.
   *   2. Cards appearing as a 4-of in ≥ LAND_FREQ_THRESHOLD fraction of
   *      decklists (high-frequency mana fixers / format staples treated as noise).
   */
  function buildManaBaseSet(allCounts: Map<string, number>[]): Set<string> {
    const n = allCounts.length;
    const exclude = new Set<string>();

    // Pass 1 — name-pattern exclusions
    for (const counts of allCounts) {
      for (const name of counts.keys()) {
        if (isLandByName(name)) exclude.add(name);
      }
    }

    // Pass 2 — high-frequency exclusion (card in 4-of in ≥15% of decks)
    const freq = new Map<string, number>();
    for (const counts of allCounts) {
      for (const [name, qty] of counts) {
        if (exclude.has(name)) continue; // already excluded
        if (qty >= 4) freq.set(name, (freq.get(name) ?? 0) + 1);
      }
    }
    for (const [name, cnt] of freq) {
      if (cnt / n >= LAND_FREQ_THRESHOLD) exclude.add(name);
    }

    return exclude;
  }

  /**
   * Build archetype fingerprint: spells (not in exclude set) with ≥ 3 copies.
   */
  function buildFingerprint(counts: Map<string, number>, exclude: Set<string>): Set<string> {
    const fp = new Set<string>();
    for (const [name, qty] of counts) {
      if (exclude.has(name)) continue;
      if (qty >= 3) fp.add(name);
    }
    return fp;
  }

  function overlap(a: Set<string>, b: Set<string>): number {
    let n = 0;
    for (const x of a) if (b.has(x)) n++;
    return n;
  }

  // Load all decklists for the most recent snapshot -------------------------
  const snap = await c.env.DB.prepare(
    `SELECT id, source_url, fetched_at FROM meta_snapshots ORDER BY fetched_at DESC LIMIT 1`
  ).first<{ id: string; source_url: string; fetched_at: number }>();

  if (!snap) return c.json({ snapshot: null, archetypes: [] });

  const rows = await c.env.DB.prepare(
    `SELECT id, name, text FROM meta_decklists WHERE snapshot_id = ? ORDER BY rowid LIMIT 100`
  ).bind(snap.id).all<{ id: string; name: string; text: string }>();

  const decks = rows.results;
  if (!decks.length) {
    return c.json({
      snapshot: { id: snap.id, source_url: snap.source_url, fetched_at: snap.fetched_at },
      archetypes: [],
    });
  }

  // Parse counts + build mana-base exclusion set ----------------------------
  const allCounts = decks.map(d => parseMainCounts(d.text));
  const manaBase  = buildManaBaseSet(allCounts);

  // Build spell fingerprints -------------------------------------------------
  const fps = allCounts.map(counts => buildFingerprint(counts, manaBase));

  // Greedy clustering --------------------------------------------------------
  type Cluster = {
    fps:     Array<Set<string>>;
    decks:   Array<{ id: string; name: string; text: string }>;
  };
  const clusters: Cluster[] = [];

  for (let i = 0; i < decks.length; i++) {
    const fp = fps[i];
    let placed = false;
    for (const cl of clusters) {
      // Check overlap against the cluster's centroid (first representative)
      if (overlap(cl.fps[0], fp) >= CLUSTER_OVERLAP) {
        cl.fps.push(fp);
        cl.decks.push(decks[i]);
        placed = true;
        break;
      }
    }
    if (!placed) {
      clusters.push({ fps: [fp], decks: [decks[i]] });
    }
  }

  // Name each cluster --------------------------------------------------------
  const total = decks.length;
  const result = clusters
    .sort((a, b) => b.decks.length - a.decks.length)
    .map((cl, idx) => {
      // Count spell card frequency across all cluster members
      const freq = new Map<string, number>();
      for (const d of cl.decks) {
        const cnts = parseMainCounts(d.text);
        for (const [name, qty] of cnts) {
          if (manaBase.has(name)) continue;
          if (qty >= 3) freq.set(name, (freq.get(name) ?? 0) + 1);
        }
      }
      const topCards = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, NAME_CARDS)
        .map(e => e[0]);
      const name  = topCards.length ? topCards.join(' / ') : `Archetype ${idx + 1}`;
      const share = cl.decks.length / total;
      const sample = cl.decks[0];
      return {
        name,
        share,
        deck_count:    cl.decks.length,
        key_cards:     topCards,
        sample_name:   sample.name,
        sample_decklist: sample.text,
      };
    });

  return c.json({
    snapshot: { id: snap.id, source_url: snap.source_url, fetched_at: snap.fetched_at },
    archetypes: result,
    total_decklists: total,
  });
});

// ── Authenticated cloud deck CRUD (/api/decks) ───────────────────────────────

/**
 * Count total mainboard + commander cards from an Arena decklist string.
 * Skips the Sideboard section.
 */
function countMainboardCards(deckText: string): number {
  let count = 0;
  let inMain = false;
  for (const raw of deckText.split('\n')) {
    const t = raw.trim();
    if (!t) { inMain = false; continue; }
    if (t === 'Deck' || t === 'Commander') { inMain = true; continue; }
    if (t === 'Sideboard') { inMain = false; continue; }
    if (!inMain) continue;
    const m = t.match(/^(\d+)\s+/);
    if (m) count += parseInt(m[1], 10);
  }
  return count;
}

type DeckDbRow = {
  id: string;
  name: string;
  text: string;
  format: string | null;
  colors: string | null;
  card_count: number;
  created_at: number;
  updated_at: number;
  is_public: number;
};

/** Convert a D1 deck row to the shape the desktop/cloud API clients expect. */
function deckRow2Api(row: DeckDbRow) {
  let colors: string[] = [];
  try { colors = JSON.parse(row.colors ?? '[]'); } catch { /* ignore */ }
  return {
    id:         row.id,
    name:       row.name,
    decklist:   row.text,
    format:     row.format ?? '',
    colors,
    card_count: row.card_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
    is_public:  row.is_public ?? 0,
  };
}

// GET /api/decks/:id — single cloud deck for the authenticated user
app.get('/api/decks/:id', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const row = await c.env.DB.prepare(
    `SELECT id, name, text, format, colors, card_count, created_at, updated_at, is_public
       FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<DeckDbRow>();
  if (!row) return c.json({ error: 'deck not found' }, 404);
  return c.json(deckRow2Api(row));
});

// GET /api/decks — list all cloud decks for the authenticated user
app.get('/api/decks', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const userId = session.user.id;
  const rows   = await c.env.DB.prepare(
    `SELECT id, name, text, format, colors, card_count, created_at, updated_at, is_public
       FROM decks
      WHERE device_id = ?
      ORDER BY updated_at DESC
      LIMIT 500`,
  ).bind(userId).all<DeckDbRow>();

  return c.json({ decks: (rows.results ?? []).map(deckRow2Api) });
});

// POST /api/decks — create a new cloud deck
app.post('/api/decks', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const userId = session.user.id;
  const body   = await c.req.json().catch(() => ({})) as {
    name?: unknown; decklist?: unknown; format?: unknown; colors?: unknown;
  };

  const name     = String(body.name ?? '').trim().slice(0, 200) || 'Untitled';
  const text     = String(body.decklist ?? 'Deck\n').trim().slice(0, 200000);
  const format   = String(body.format   ?? '').trim().toLowerCase().slice(0, 30);
  const colorsRaw = Array.isArray(body.colors)
    ? JSON.stringify((body.colors as unknown[]).map(x => String(x)).filter(Boolean))
    : '[]';
  const cardCount = countMainboardCards(text);
  const id        = genUuid();
  const now       = Date.now();

  await c.env.DB.prepare(
    `INSERT INTO decks (id, device_id, name, text, format, colors, card_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, userId, name, text, format, colorsRaw, cardCount, now, now).run();

  const row = await c.env.DB.prepare(
    `SELECT id, name, text, format, colors, card_count, created_at, updated_at, is_public
       FROM decks WHERE id = ?`,
  ).bind(id).first<DeckDbRow>();

  if (!row) return c.json({ error: 'failed to create deck' }, 500);
  return c.json(deckRow2Api(row), 201);
});

// PUT /api/decks/:id — update an existing cloud deck
app.put('/api/decks/:id', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);

  // Verify ownership
  const existing = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!existing) return c.json({ error: 'deck not found' }, 404);

  const body    = await c.req.json().catch(() => ({})) as {
    name?: unknown; decklist?: unknown; format?: unknown; colors?: unknown;
    active_branch?: unknown;
  };
  const fields:  string[]  = [];
  const values:  unknown[] = [];

  if (body.name !== undefined) {
    fields.push('name = ?');
    values.push(String(body.name).trim().slice(0, 200) || 'Untitled');
  }
  if (body.decklist !== undefined) {
    const text = String(body.decklist).trim().slice(0, 200000);
    fields.push('text = ?');
    values.push(text);
    fields.push('card_count = ?');
    values.push(countMainboardCards(text));
  }
  if (body.format !== undefined) {
    fields.push('format = ?');
    values.push(String(body.format).trim().toLowerCase().slice(0, 30));
  }
  if (body.colors !== undefined) {
    fields.push('colors = ?');
    values.push(Array.isArray(body.colors)
      ? JSON.stringify((body.colors as unknown[]).map(x => String(x)).filter(Boolean))
      : '[]');
  }
  if (body.active_branch !== undefined) {
    // Verify the branch exists for this deck before switching
    const branchExists = await c.env.DB.prepare(
      `SELECT name FROM deck_branch WHERE deck_id = ? AND name = ?`,
    ).bind(deckId, String(body.active_branch).slice(0, 100)).first<{ name: string }>();
    if (!branchExists) return c.json({ error: 'branch not found' }, 404);
    fields.push('active_branch = ?');
    values.push(String(body.active_branch).slice(0, 100));
    // Also update decks.text to match branch HEAD
    const head = await c.env.DB.prepare(
      `SELECT dc.decklist FROM deck_commit dc JOIN deck_branch db ON db.head_commit_id = dc.id
       WHERE db.deck_id = ? AND db.name = ?`,
    ).bind(deckId, String(body.active_branch).slice(0, 100)).first<{ decklist: string }>();
    if (head) {
      fields.push('text = ?');
      values.push(head.decklist);
      fields.push('card_count = ?');
      values.push(countMainboardCards(head.decklist));
    }
  }
  if (fields.length === 0) return c.json({ error: 'nothing to update' }, 400);

  const now = Date.now();
  fields.push('updated_at = ?');
  values.push(now);
  values.push(deckId);
  values.push(userId);

  await c.env.DB.prepare(
    `UPDATE decks SET ${fields.join(', ')} WHERE id = ? AND device_id = ?`,
  ).bind(...values).run();

  const row = await c.env.DB.prepare(
    `SELECT id, name, text, format, colors, card_count, created_at, updated_at, is_public
       FROM decks WHERE id = ?`,
  ).bind(deckId).first<DeckDbRow>();
  if (!row) return c.json({ error: 'deck not found after update' }, 500);
  return c.json(deckRow2Api(row));
});

// DELETE /api/decks/:id — delete a cloud deck
app.delete('/api/decks/:id', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);

  const result = await c.env.DB.prepare(
    `DELETE FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).run();

  if (!result.meta.changes) return c.json({ error: 'deck not found' }, 404);
  return c.json({ ok: true });
});

// ── Existing anonymous device / deck / collection routes ──────────────────────

app.post('/devices', async (c) => {
  const now = Date.now();
  let deviceId: string | undefined;
  try {
    const body = await c.req.json().catch(() => ({})) as { device_id?: unknown };
    if (isValidDeviceId(body.device_id)) deviceId = body.device_id;
  } catch (_) { /* ignore */ }

  if (!deviceId) deviceId = randomHex(16);

  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  return c.json({ device_id: deviceId });
});

app.get('/collection/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  const rows = await c.env.DB.prepare(
    `SELECT card_name FROM cards_owned WHERE device_id = ? ORDER BY created_at ASC`
  ).bind(resolvedId).all<{ card_name: string }>();

  return c.json({ device_id: resolvedId, cards: rows.results.map(r => r.card_name) });
});

app.post('/collection/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const body = await c.req.json() as { cards?: unknown };
  if (!Array.isArray(body.cards)) return c.json({ error: 'cards must be an array' }, 400);
  if (body.cards.length > 50000) return c.json({ error: 'too many cards' }, 400);

  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  await c.env.DB.prepare(`DELETE FROM cards_owned WHERE device_id = ?`).bind(resolvedId).run();

  const clean: string[] = body.cards.map((c: unknown) => String(c).slice(0, 200)).filter(Boolean);
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    const ph = chunk.map(() => '(?, ?, ?)').join(', ');
    const vals = chunk.flatMap(name => [resolvedId, name, now]);
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO cards_owned (device_id, card_name, created_at) VALUES ${ph}`
    ).bind(...vals).run();
  }

  return c.json({ ok: true, count: clean.length });
});

app.get('/decks/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  const rows = await c.env.DB.prepare(
    `SELECT id, name, updated_at, is_public, slug FROM decks WHERE device_id = ? ORDER BY updated_at DESC LIMIT 100`
  ).bind(resolvedId).all<{ id: string; name: string; updated_at: number; is_public: number; slug: string | null }>();

  return c.json({ decks: rows.results });
});

app.get('/decks/:device_id/:deck_id', async (c) => {
  const deviceId = c.req.param('device_id');
  const deckId   = c.req.param('deck_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);
  if (!isValidUuid(deckId))       return c.json({ error: 'invalid deck_id' }, 400);

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  const row = await c.env.DB.prepare(
    `SELECT id, name, text, updated_at FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, resolvedId).first();

  if (!row) return c.json({ error: 'deck not found' }, 404);
  return c.json(row);
});

app.post('/decks/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const body = await c.req.json() as { name?: unknown; text?: unknown; id?: unknown };
  const name = String(body.name ?? '').trim().slice(0, 200);
  const text = String(body.text ?? '').trim().slice(0, 100000);
  if (!name) return c.json({ error: 'name required' }, 400);
  if (!text) return c.json({ error: 'text required' }, 400);

  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  let deckId = isValidUuid(body.id) ? body.id : genUuid();

  await c.env.DB.prepare(
    `INSERT INTO decks (id, device_id, name, text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, text=excluded.text, updated_at=excluded.updated_at`
  ).bind(deckId, resolvedId, name, text, now, now).run();

  return c.json({ ok: true, id: deckId });
});

app.delete('/decks/:device_id/:deck_id', async (c) => {
  const deviceId = c.req.param('device_id');
  const deckId   = c.req.param('deck_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);
  if (!isValidUuid(deckId))       return c.json({ error: 'invalid deck_id' }, 400);

  const device = await c.env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first<{ linked_to: string | null }>();
  const resolvedId = device?.linked_to ?? deviceId;

  await c.env.DB.prepare(
    `DELETE FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, resolvedId).run();

  return c.json({ ok: true });
});

// ── Deck sharing ──────────────────────────────────────────────────────────────

/** Slugify a deck name for use in a vanity share URL. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'deck';
}

/** Ensure a slug is unique for a given owner, appending -2, -3, … if needed. */
async function uniqueSlug(db: D1Database, ownerId: string, base: string, excludeId?: string): Promise<string> {
  let candidate = base;
  for (let i = 2; i <= 50; i++) {
    const existing = await db.prepare(
      `SELECT id FROM decks WHERE device_id = ? AND slug = ?${excludeId ? ' AND id != ?' : ''}`
    ).bind(...(excludeId ? [ownerId, candidate, excludeId] : [ownerId, candidate])).first<{ id: string }>();
    if (!existing) return candidate;
    candidate = `${base}-${i}`;
  }
  return `${base}-${Date.now()}`;
}

// PUT /api/deck/:id/publish — toggle public + set vanity slug (auth required)
app.put('/api/deck/:id/publish', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);

  const deckId  = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);

  const userId   = session.user.id;
  const username = (session.user as unknown as { username?: string }).username ?? session.user.name;
  if (!username) return c.json({ error: 'account has no username' }, 400);

  // Verify ownership
  const deck = await c.env.DB.prepare(
    `SELECT id, name, is_public, slug FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, userId).first<{ id: string; name: string; is_public: number; slug: string | null }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);

  const body    = await c.req.json() as { is_public?: boolean; slug?: string };
  const isPublic = body.is_public ? 1 : 0;

  let slug: string | null = null;
  if (isPublic) {
    const rawSlug = body.slug
      ? String(body.slug).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
      : slugify(deck.name);
    slug = await uniqueSlug(c.env.DB, userId, rawSlug || slugify(deck.name), deckId);
  }

  await c.env.DB.prepare(
    `UPDATE decks SET is_public = ?, slug = ? WHERE id = ? AND device_id = ?`
  ).bind(isPublic, slug, deckId, userId).run();

  const shareUrl = isPublic && slug
    ? `https://prmichaelsen.github.io/spellscape/?share=${encodeURIComponent(username)}/${encodeURIComponent(slug)}`
    : null;

  return c.json({ ok: true, is_public: isPublic === 1, slug, share_url: shareUrl, username });
});

// GET /api/shared/:username/:slug — fetch a public deck by vanity URL (no auth)
// Optional query param: ?ref=<commitId|shortHash> — returns that commit's decklist snapshot.
app.get('/api/shared/:username/:slug', async (c) => {
  const username = c.req.param('username');
  const slug     = c.req.param('slug');

  if (!username || !slug) return c.json({ error: 'invalid params' }, 400);

  const row = await c.env.DB.prepare(`
    SELECT d.id, d.name, d.text, d.created_at, d.updated_at,
           COALESCE(u.username, u.name) AS owner_username,
           COUNT(l.device_id) AS like_count
    FROM decks d
    JOIN user u ON d.device_id = u.id
    LEFT JOIN deck_likes l ON l.deck_id = d.id
    WHERE (u.username = ? OR u.name = ?)
      AND d.slug = ?
      AND d.is_public = 1
    GROUP BY d.id
    LIMIT 1
  `).bind(username, username, slug).first<{
    id: string;
    name: string;
    text: string;
    created_at: number;
    updated_at: number;
    owner_username: string | null;
    like_count: number;
  }>();

  if (!row) return c.json({ error: 'deck not found or not public' }, 404);

  // Phase 2: ?ref=<commitId|shortHash> — serve a specific commit snapshot.
  const refParam = c.req.query('ref');
  let deckText = row.text;
  let refCommitId: string | null = null;
  if (refParam) {
    const ref = String(refParam).slice(0, 36).toLowerCase();
    // Try exact UUID match first; fall back to prefix scan for short hashes (7+ chars).
    let commit: { id: string; decklist: string } | null = null;
    if (ref.length >= 7) {
      commit = await c.env.DB.prepare(
        `SELECT id, decklist FROM deck_commit WHERE deck_id = ? AND LOWER(id) LIKE ? LIMIT 1`,
      ).bind(row.id, `${ref}%`).first<{ id: string; decklist: string }>();
    }
    if (!commit) return c.json({ error: 'ref not found' }, 404);
    deckText     = commit.decklist;
    refCommitId  = commit.id;
  }

  return c.json({
    deck: {
      id: row.id,
      name: row.name,
      text: deckText,
      username: row.owner_username ?? username,
      slug,
      created_at: row.created_at,
      updated_at: row.updated_at,
      like_count: row.like_count ?? 0,
      ...(refCommitId ? { ref_commit_id: refCommitId } : {}),
    },
  });
});

// GET /api/shared/recent — list recently published decks (no auth)
// ?sort=recent (default) | likes — controls ordering
app.get('/api/shared/recent', async (c) => {
  const sortParam = c.req.query('sort') ?? 'recent';
  const orderBy = sortParam === 'likes'
    ? 'like_count DESC, d.updated_at DESC'
    : 'd.updated_at DESC';

  const rows = await c.env.DB.prepare(`
    SELECT d.id, d.name, d.slug, d.updated_at,
           COALESCE(u.username, u.name) AS owner_username,
           COUNT(l.device_id) AS like_count
    FROM decks d
    JOIN user u ON d.device_id = u.id
    LEFT JOIN deck_likes l ON l.deck_id = d.id
    WHERE d.is_public = 1 AND d.slug IS NOT NULL
    GROUP BY d.id
    ORDER BY ${orderBy}
    LIMIT 20
  `).all<{
    id: string;
    name: string;
    slug: string;
    updated_at: number;
    owner_username: string | null;
    like_count: number;
  }>();

  return c.json({
    decks: (rows.results ?? []).map(r => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      updated_at: r.updated_at,
      username: r.owner_username ?? 'unknown',
      like_count: r.like_count ?? 0,
    })),
  });
});

// POST /api/shared/:username/:slug/like — toggle like on a public deck (no auth required)
// Body: { device_id: string }
// Returns: { liked: boolean, like_count: number }
app.post('/api/shared/:username/:slug/like', async (c) => {
  const username = c.req.param('username');
  const slug     = c.req.param('slug');

  if (!username || !slug) return c.json({ error: 'invalid params' }, 400);

  let body: { device_id?: string } = {};
  try { body = await c.req.json(); } catch (e) { /* missing body */ }

  const deviceId = body.device_id;
  if (!deviceId || typeof deviceId !== 'string' || !/^[0-9a-f]{16}$/.test(deviceId)) {
    return c.json({ error: 'device_id required (16-char hex)' }, 400);
  }

  // Look up the deck (must be public)
  const deck = await c.env.DB.prepare(`
    SELECT d.id FROM decks d
    JOIN user u ON d.device_id = u.id
    WHERE (u.username = ? OR u.name = ?)
      AND d.slug = ?
      AND d.is_public = 1
    LIMIT 1
  `).bind(username, username, slug).first<{ id: string }>();

  if (!deck) return c.json({ error: 'deck not found or not public' }, 404);

  const deckId = deck.id;

  // Check if already liked
  const existing = await c.env.DB.prepare(
    `SELECT 1 FROM deck_likes WHERE deck_id = ? AND device_id = ? LIMIT 1`
  ).bind(deckId, deviceId).first();

  if (existing) {
    // Unlike
    await c.env.DB.prepare(
      `DELETE FROM deck_likes WHERE deck_id = ? AND device_id = ?`
    ).bind(deckId, deviceId).run();
  } else {
    // Like
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO deck_likes(deck_id, device_id) VALUES(?, ?)`
    ).bind(deckId, deviceId).run();
  }

  // Count current likes
  const countRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM deck_likes WHERE deck_id = ?`
  ).bind(deckId).first<{ n: number }>();

  return c.json({
    liked: !existing,
    like_count: countRow?.n ?? 0,
  });
});

app.post('/link/create/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const now     = Date.now();
  const code    = randomCode();
  const expires = now + 10 * 60 * 1000;

  await c.env.DB.prepare(
    `DELETE FROM link_codes WHERE expires_at < ?`
  ).bind(now).run();

  await c.env.DB.prepare(
    `INSERT OR REPLACE INTO link_codes (code, device_id, created_at, expires_at) VALUES (?, ?, ?, ?)`
  ).bind(code, deviceId, now, expires).run();

  return c.json({ code, expires_at: expires });
});

app.post('/link/join/:device_id', async (c) => {
  const deviceId = c.req.param('device_id');
  if (!isValidDeviceId(deviceId)) return c.json({ error: 'invalid device_id' }, 400);

  const body = await c.req.json() as { code?: unknown };
  const code = String(body.code ?? '').toUpperCase().trim();
  if (!/^[A-Z0-9]{6}$/.test(code)) return c.json({ error: 'invalid code' }, 400);

  const now = Date.now();
  const row = await c.env.DB.prepare(
    `SELECT device_id FROM link_codes WHERE code = ? AND expires_at > ?`
  ).bind(code, now).first<{ device_id: string }>();

  if (!row) return c.json({ error: 'code not found or expired' }, 404);
  if (row.device_id === deviceId) return c.json({ error: 'cannot link to yourself' }, 400);

  await c.env.DB.prepare(
    `UPDATE devices SET linked_to = ? WHERE id = ?`
  ).bind(row.device_id, deviceId).run();

  const myCards = await c.env.DB.prepare(
    `SELECT card_name, created_at FROM cards_owned WHERE device_id = ?`
  ).bind(deviceId).all<{ card_name: string; created_at: number }>();

  for (const card of myCards.results) {
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO cards_owned (device_id, card_name, created_at) VALUES (?, ?, ?)`
    ).bind(row.device_id, card.card_name, card.created_at).run();
  }
  await c.env.DB.prepare(
    `DELETE FROM cards_owned WHERE device_id = ?`
  ).bind(deviceId).run();

  await c.env.DB.prepare(
    `DELETE FROM link_codes WHERE code = ?`
  ).bind(code).run();

  return c.json({ ok: true, linked_to: row.device_id });
});

// ── Fallback ──────────────────────────────────────────────────────────────────

app.notFound((c) => c.json({ error: 'not found' }, 404));
app.onError((e, c) => {
  console.error(e);
  return c.json({ error: 'internal error' }, 500);
});

// ── Cron: daily card cache sync + per-set model probe ─────────────────────────

/**
 * Sync card rows from Scryfall for sets not yet cached.
 * Runs at most MAX_SETS_PER_CRON sets per invocation to stay within 30s.
 */
async function runCardCacheSync(
  db: D1Database,
  options: { maxSets?: number; monthsBack?: number } = {},
): Promise<void> {
  const { maxSets = MAX_SETS_PER_CRON, monthsBack = 0 } = options;
  // 1. Fetch Scryfall /sets
  const setsRes = await scryfallFetch(`${SCRYFALL_BASE}/sets`);
  if (!setsRes.ok) {
    console.error('[cron] Scryfall /sets failed:', setsRes.status);
    return;
  }
  const setsBody = await setsRes.json() as {
    data: Array<{
      code: string; set_type: string; name: string;
      released_at: string; card_count: number;
    }>;
  };

  // 2. Filter to cacheable set types
  const eligible = setsBody.data.filter(s => CACHEABLE_SET_TYPES.has(s.set_type));

  // 3. Find which sets already have cards in cache.
  //    Chunk to 90 params per query to stay under D1's parameter limit.
  const setCodes = eligible.map(s => s.code);
  const cachedCodes = new Set<string>();
  for (let i = 0; i < setCodes.length; i += 90) {
    const chunk = setCodes.slice(i, i + 90);
    const ph = chunk.map(() => '?').join(',');
    const cached = await db.prepare(
      `SELECT DISTINCT set_code FROM cards_cache WHERE set_code IN (${ph})`
    ).bind(...chunk).all<{ set_code: string }>();
    (cached.results ?? []).forEach(r => cachedCodes.add(r.set_code));
  }

  // 4. Process up to maxSets uncached sets (newest first).
  //    When monthsBack > 0, skip sets older than that many months.
  const cutoffDate = monthsBack > 0
    ? new Date(Date.now() - monthsBack * 30.5 * 24 * 3600 * 1000).toISOString().slice(0, 10)
    : null;

  const toSync = eligible
    .filter(s => !cachedCodes.has(s.code))
    .filter(s => cutoffDate === null || s.released_at >= cutoffDate)
    .sort((a, b) => b.released_at.localeCompare(a.released_at))
    .slice(0, maxSets);

  for (const set of toSync) {
    console.log(`[cron] syncing set ${set.code} (${set.name})`);
    let url: string | null = `${SCRYFALL_BASE}/cards/search?q=e:${set.code}&unique=cards&order=name`;
    let page = 0;

    while (url) {
      await sleep(SCRYFALL_DELAY_MS);
      const res = await scryfallFetch(url);
      if (!res.ok) {
        console.error(`[cron] Scryfall search failed for ${set.code}: ${res.status}`);
        break;
      }
      const body = await res.json() as {
        data: Array<{
          id: string; name: string; mana_cost?: string; type_line?: string;
          oracle_text?: string; colors?: string[]; color_identity?: string[];
          legalities?: Record<string, string>; set: string; released_at: string;
        }>;
        has_more: boolean;
        next_page?: string;
      };

      // Batch insert cards via db.batch() — one HTTP round-trip per page
      // instead of one per card, cutting D1 round-trips by ~175×.
      const stmts = body.data.map(card =>
        db.prepare(`
          INSERT OR IGNORE INTO cards_cache
            (id, name, mana_cost, type_line, oracle_text, colors,
             color_identity, legalities, set_code, released_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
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
        )
      );
      if (stmts.length > 0) await db.batch(stmts);

      page++;
      url = body.has_more ? (body.next_page ?? null) : null;
    }

    console.log(`[cron] synced set ${set.code} (${page} pages)`);
  }
}

/**
 * Run per-set knowledge probes for the current model.
 * For each set not yet probed, ask the model to list 15 cards;
 * score against cards_cache. Mark KNOWN (>=0.80) or UNKNOWN.
 * Stop after 3 consecutive KNOWN sets.
 */
async function runSetProbes(db: D1Database, gatewayToken: string): Promise<void> {
  // Get all cached set codes ordered newest-first
  const setsRes = await db.prepare(
    `SELECT DISTINCT set_code FROM cards_cache ORDER BY rowid DESC`
  ).all<{ set_code: string }>();
  const setCodes = (setsRes.results ?? []).map(r => r.set_code);
  if (setCodes.length === 0) return;

  // Find already-probed set codes for this model
  const probed = await db.prepare(
    `SELECT set_code FROM set_model_probes WHERE model_id = ?`
  ).bind(AI_MODEL).all<{ set_code: string }>();
  const probedCodes = new Set((probed.results ?? []).map(r => r.set_code));

  let consecutive_known = 0;
  for (const setCode of setCodes) {
    if (probedCodes.has(setCode)) {
      // Check if it was KNOWN — count toward stop threshold
      const p = await db.prepare(
        `SELECT status FROM set_model_probes WHERE model_id = ? AND set_code = ?`
      ).bind(AI_MODEL, setCode).first<{ status: string }>();
      if (p?.status === 'KNOWN') {
        consecutive_known++;
        if (consecutive_known >= 3) break;
      } else {
        consecutive_known = 0;
      }
      continue;
    }

    // Probe: ask model to list 15 cards from this set using structured output.
    // claude-opus-5-5: use effort:"low" to reduce/skip adaptive thinking so
    // the token budget is not exhausted before the JSON response is written.
    // At effort:"low" thinking may still consume ~800 tokens; max_tokens:2500
    // leaves ~1700 for the actual JSON response (plenty for 15 card entries).
    const probePayload = {
      model: AI_MODEL,
      max_tokens: 2500,
      output_config: {
        effort: 'low' as const,
        format: {
          type: 'json_schema' as const,
          schema: {
            type: 'object' as const,
            properties: {
              cards: {
                type: 'array' as const,
                items: {
                  type: 'object' as const,
                  properties: {
                    name: { type: 'string' as const },
                    mana_cost: { type: 'string' as const },
                  },
                  required: ['name', 'mana_cost'] as const,
                  additionalProperties: false as const,
                },
              },
            },
            required: ['cards'] as const,
            additionalProperties: false as const,
          },
        },
      },
      messages: [{
        role: 'user',
        content: `List exactly 15 cards from the Magic: The Gathering set with code "${setCode}". For each card give its exact Oracle name and mana cost.`,
      }],
    };

    let score = 0;
    try {
      const r = await fetch(`https://gateway.reflecttech.ai/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${gatewayToken}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(probePayload),
      });
      if (r.ok) {
        const body = await r.json() as { content?: Array<{ type: string; text?: string }> };
        const textBlock = body.content?.find(b => b.type === 'text');
        const raw = textBlock?.text ?? '';
        const parsed = JSON.parse(raw) as { cards?: Array<{ name: string }> };
        const probeCards = (parsed.cards ?? []).map(c => c.name.trim().toLowerCase());

        // Count how many match names in cache
        if (probeCards.length > 0) {
          let matches = 0;
          for (const name of probeCards) {
            const hit = await db.prepare(
              `SELECT 1 FROM cards_cache WHERE set_code = ? AND LOWER(name) = ? LIMIT 1`
            ).bind(setCode, name).first();
            if (hit) matches++;
          }
          score = matches / probeCards.length;
        }
      }
    } catch (err) {
      console.error(`[cron] probe error for ${setCode}:`, err);
    }

    const status = score >= 0.80 ? 'KNOWN' : 'UNKNOWN';
    await db.prepare(`
      INSERT OR REPLACE INTO set_model_probes (model_id, set_code, score, status, probed_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(AI_MODEL, setCode, score, status, Date.now()).run();

    console.log(`[cron] probe ${setCode}: score=${score.toFixed(2)} status=${status}`);

    if (status === 'KNOWN') {
      consecutive_known++;
      if (consecutive_known >= 3) break;
    } else {
      consecutive_known = 0;
    }

    await sleep(500); // pace between probe calls
  }
}

// ── Deck Version History — Phase 1 ───────────────────────────────────────────
//
//   GET    /api/decks/:id/commits                   → list commits (paged)
//   POST   /api/decks/:id/commits                   → create commit
//   POST   /api/decks/:id/commits/draft-message     → AI-draft commit message
//   GET    /api/decks/:id/commits/:cId              → single commit
//   GET    /api/decks/:id/commits/:cId/diff         → diff vs parent
//   GET    /api/decks/:id/commits/:aId/diff/:bId    → diff any two commits
//   GET    /api/decks/:id/branches                  → list branches
//   POST   /api/decks/:id/branches                  → create branch
//   DELETE /api/decks/:id/branches/:name            → delete branch
//   POST   /api/decks/:id/checkout                  → checkout a commit

type CommitRow = {
  id: string; deck_id: string; branch_name: string;
  parent_id: string | null; author_id: string; message: string;
  decklist: string; content_hash: string; created_at: number;
};
type BranchRow = {
  deck_id: string; name: string; head_commit_id: string;
  created_at: number; updated_at: number;
};
type DiffEntry = { name: string; count: number };
type DiffResult = {
  added: DiffEntry[];
  removed: DiffEntry[];
  changed: Array<{ name: string; from: number; to: number }>;
};

/** SHA-256 of a normalised Arena decklist for change-detection. */
async function computeContentHash(decklist: string): Promise<string> {
  const sections: Record<string, string[]> = {};
  let cur = 'deck';
  for (const raw of decklist.split('\n')) {
    const t = raw.trim();
    if (!t) continue;
    const up = t.toUpperCase();
    if (up === 'DECK' || up === 'MAIN') { cur = 'deck'; continue; }
    if (up === 'SIDEBOARD')             { cur = 'sideboard'; continue; }
    if (up === 'COMMANDER')             { cur = 'commander'; continue; }
    if (up === 'COMPANION')             { cur = 'companion'; continue; }
    if (!sections[cur]) sections[cur] = [];
    sections[cur].push(t);
  }
  for (const key of Object.keys(sections)) {
    sections[key].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  }
  const order = ['deck', 'sideboard', 'commander', 'companion'];
  const parts = order.filter(k => sections[k]?.length)
    .map(k => `${k}\n${sections[k].join('\n')}`);
  const normalized = parts.join('\n\n');
  const buf  = new TextEncoder().encode(normalized);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/** Parse Arena decklist into per-section name→count maps. */
function parseDecklistSections(text: string): Record<string, Map<string, number>> {
  const secs: Record<string, Map<string, number>> = {};
  let cur = 'deck';
  for (const raw of text.split('\n')) {
    const t = raw.trim();
    if (!t) continue;
    const up = t.toUpperCase();
    if (up === 'DECK' || up === 'MAIN') { cur = 'deck'; continue; }
    if (up === 'SIDEBOARD')             { cur = 'sideboard'; continue; }
    if (up === 'COMMANDER')             { cur = 'commander'; continue; }
    if (up === 'COMPANION')             { cur = 'companion'; continue; }
    const m = t.match(/^(\d+)\s+(.+?)(?:\s+\([A-Za-z0-9]+\))?(?:\s+\d+)?$/);
    if (!m) continue;
    if (!secs[cur]) secs[cur] = new Map();
    secs[cur].set(m[2].trim(), (secs[cur].get(m[2].trim()) ?? 0) + parseInt(m[1], 10));
  }
  return secs;
}

/** Diff two Arena decklist strings. Mainboard-only. */
function diffDeckTexts(aText: string, bText: string): DiffResult {
  const aMain = parseDecklistSections(aText)['deck'] ?? new Map<string, number>();
  const bMain = parseDecklistSections(bText)['deck'] ?? new Map<string, number>();
  const added: DiffEntry[] = [], removed: DiffEntry[] = [];
  const changed: Array<{ name: string; from: number; to: number }> = [];
  const all = new Set([...aMain.keys(), ...bMain.keys()]);
  for (const name of all) {
    const a = aMain.get(name) ?? 0, b = bMain.get(name) ?? 0;
    if (a === b) continue;
    if (a === 0) added.push({ name, count: b });
    else if (b === 0) removed.push({ name, count: a });
    else changed.push({ name, from: a, to: b });
  }
  return { added, removed, changed };
}

/** Create the first commit + branch for a deck with no history. */
async function bootstrapDeckHistory(
  db: D1Database, deckId: string, userId: string, decklist: string,
): Promise<void> {
  const hash = await computeContentHash(decklist);
  const cid  = genUuid();
  const now  = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare(
      `INSERT INTO deck_commit
         (id, deck_id, branch_name, parent_id, author_id, message, decklist, content_hash, created_at)
       VALUES (?, ?, 'main', NULL, ?, 'Initial commit', ?, ?, ?)`,
    ).bind(cid, deckId, userId, decklist, hash, now),
    db.prepare(
      `INSERT INTO deck_branch (deck_id, name, head_commit_id, created_at, updated_at)
       VALUES (?, 'main', ?, ?, ?) ON CONFLICT(deck_id, name) DO NOTHING`,
    ).bind(deckId, cid, now, now),
    db.prepare(`UPDATE decks SET active_branch = 'main' WHERE id = ?`).bind(deckId),
  ]);
}

/** Ensure history exists; no-op if already bootstrapped. */
async function ensureDeckBootstrapped(
  db: D1Database, deckId: string, userId: string,
): Promise<void> {
  const ex = await db.prepare(
    `SELECT deck_id FROM deck_branch WHERE deck_id = ? LIMIT 1`,
  ).bind(deckId).first<{ deck_id: string }>();
  if (ex) return;
  const deck = await db.prepare(
    `SELECT text FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ text: string }>();
  if (!deck) return;
  await bootstrapDeckHistory(db, deckId, userId, deck.text);
}

/** Short commit summary for AI draft input (adds/removes). */
function commitDiffSummary(diff: DiffResult): string {
  const parts: string[] = [];
  for (const e of diff.added)   parts.push(`+${e.count} ${e.name}`);
  for (const e of diff.removed) parts.push(`-${e.count} ${e.name}`);
  for (const e of diff.changed) parts.push(`${e.name} ${e.from}→${e.to}`);
  return parts.join(', ') || 'no mainboard changes';
}

// GET /api/decks/:id/commits — list commits on a branch (newest first, paged)
app.get('/api/decks/:id/commits', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);

  await ensureDeckBootstrapped(c.env.DB, deckId, userId);

  const branch   = String(c.req.query('branch') ?? 'main').slice(0, 100);
  const page     = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
  const pageSize = 20;
  const offset   = (page - 1) * pageSize;

  const rows = await c.env.DB.prepare(
    `SELECT id, deck_id, branch_name, parent_id, author_id, message, content_hash, created_at
       FROM deck_commit
      WHERE deck_id = ? AND branch_name = ?
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?`,
  ).bind(deckId, branch, pageSize, offset).all<Omit<CommitRow, 'decklist'>>();

  const activeBranch = await c.env.DB.prepare(
    `SELECT active_branch FROM decks WHERE id = ?`,
  ).bind(deckId).first<{ active_branch: string }>();

  return c.json({
    commits: (rows.results ?? []).map(r => ({
      id:          r.id,
      shortHash:   r.id.slice(0, 7),
      branchName:  r.branch_name,
      parentId:    r.parent_id,
      message:     r.message,
      contentHash: r.content_hash,
      createdAt:   r.created_at,
    })),
    branch,
    activeBranch: activeBranch?.active_branch ?? 'main',
    page,
    pageSize,
  });
});

// POST /api/decks/:id/commits/draft-message — AI-draft commit message
// (registered BEFORE the /:cId wildcard route)
app.post('/api/decks/:id/commits/draft-message', async (c) => {
  if (!c.env.GATEWAY_TOKEN) return c.json({ error: 'AI unavailable' }, 503);
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);
  const body = await c.req.json().catch(() => ({})) as {
    decklist?: unknown; parentCommitId?: unknown;
  };
  const decklist = String(body.decklist ?? '').trim().slice(0, 200000);
  let parentText = '';
  if (body.parentCommitId && isValidUuid(String(body.parentCommitId))) {
    const par = await c.env.DB.prepare(
      `SELECT decklist FROM deck_commit WHERE id = ? AND deck_id = ?`,
    ).bind(String(body.parentCommitId), deckId).first<{ decklist: string }>();
    if (par) parentText = par.decklist;
  }
  const diff    = parentText ? diffDeckTexts(parentText, decklist) : { added: [], removed: [], changed: [] };
  const summary = commitDiffSummary(diff);
  const schema  = { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] };
  const { result } = await callGatewayStructured<{ message: string }>(
    c.env.GATEWAY_TOKEN,
    'You write short MTG deck commit messages (< 60 chars). Summarize the deck change as an imperative sentence. Examples: "Add 4 Thoughtseize to sideboard", "Replace Shock with Lightning Bolt", "Initial commit".',
    `Deck changes: ${summary}`,
    schema, 300,
  );
  return c.json({ message: result?.message ?? summary });
});

// POST /api/decks/:id/commits — create a commit
app.post('/api/decks/:id/commits', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, text, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; text: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);
  await ensureDeckBootstrapped(c.env.DB, deckId, userId);

  const body = await c.req.json().catch(() => ({})) as {
    message?: unknown; decklist?: unknown;
  };
  const decklist = String(body.decklist ?? deck.text).trim().slice(0, 200000);
  const message  = String(body.message ?? '').trim().slice(0, 500) || 'Update deck';
  const hash     = await computeContentHash(decklist);
  const branch   = deck.active_branch ?? 'main';

  // 409 if nothing changed vs HEAD
  const headBranch = await c.env.DB.prepare(
    `SELECT head_commit_id FROM deck_branch WHERE deck_id = ? AND name = ?`,
  ).bind(deckId, branch).first<{ head_commit_id: string }>();
  if (headBranch) {
    const head = await c.env.DB.prepare(
      `SELECT content_hash FROM deck_commit WHERE id = ?`,
    ).bind(headBranch.head_commit_id).first<{ content_hash: string }>();
    if (head?.content_hash === hash) return c.json({ error: 'nothing changed' }, 409);
  }
  const commitId = genUuid();
  const parentId = headBranch?.head_commit_id ?? null;
  const now      = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO deck_commit
         (id, deck_id, branch_name, parent_id, author_id, message, decklist, content_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(commitId, deckId, branch, parentId, userId, message, decklist, hash, now),
    c.env.DB.prepare(
      `INSERT INTO deck_branch (deck_id, name, head_commit_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(deck_id, name) DO UPDATE SET head_commit_id = excluded.head_commit_id, updated_at = excluded.updated_at`,
    ).bind(deckId, branch, commitId, now, now),
    c.env.DB.prepare(
      `UPDATE decks SET text = ?, updated_at = ? WHERE id = ?`,
    ).bind(decklist, now * 1000, deckId),
  ]);
  return c.json({ commitId, shortHash: commitId.slice(0, 7), message, createdAt: now }, 201);
});

// GET /api/decks/:id/commits/:cId — single commit (includes decklist)
app.get('/api/decks/:id/commits/:cId', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  const cId    = c.req.param('cId');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);
  const commit = await c.env.DB.prepare(
    `SELECT id, branch_name, parent_id, author_id, message, decklist, content_hash, created_at
       FROM deck_commit WHERE id = ? AND deck_id = ?`,
  ).bind(cId, deckId).first<CommitRow>();
  if (!commit) return c.json({ error: 'commit not found' }, 404);
  return c.json({
    id: commit.id, shortHash: commit.id.slice(0, 7),
    branchName: commit.branch_name, parentId: commit.parent_id,
    message: commit.message, decklist: commit.decklist,
    contentHash: commit.content_hash, createdAt: commit.created_at,
  });
});

// GET /api/decks/:id/commits/:cId/diff — diff a commit vs its parent
app.get('/api/decks/:id/commits/:cId/diff', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  const cId    = c.req.param('cId');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);
  const commit = await c.env.DB.prepare(
    `SELECT decklist, parent_id FROM deck_commit WHERE id = ? AND deck_id = ?`,
  ).bind(cId, deckId).first<{ decklist: string; parent_id: string | null }>();
  if (!commit) return c.json({ error: 'commit not found' }, 404);
  let parentText = '';
  if (commit.parent_id) {
    const par = await c.env.DB.prepare(
      `SELECT decklist FROM deck_commit WHERE id = ?`,
    ).bind(commit.parent_id).first<{ decklist: string }>();
    if (par) parentText = par.decklist;
  }
  return c.json(diffDeckTexts(parentText, commit.decklist));
});

// GET /api/decks/:id/commits/:aId/diff/:bId — diff any two commits
app.get('/api/decks/:id/commits/:aId/diff/:bId', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  const aId    = c.req.param('aId');
  const bId    = c.req.param('bId');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);
  const [cA, cB] = await Promise.all([
    c.env.DB.prepare(`SELECT decklist FROM deck_commit WHERE id = ? AND deck_id = ?`)
      .bind(aId, deckId).first<{ decklist: string }>(),
    c.env.DB.prepare(`SELECT decklist FROM deck_commit WHERE id = ? AND deck_id = ?`)
      .bind(bId, deckId).first<{ decklist: string }>(),
  ]);
  if (!cA || !cB) return c.json({ error: 'one or both commits not found' }, 404);
  return c.json(diffDeckTexts(cA.decklist, cB.decklist));
});

// GET /api/decks/:id/branches — list branches for a deck
app.get('/api/decks/:id/branches', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);
  await ensureDeckBootstrapped(c.env.DB, deckId, userId);
  const rows = await c.env.DB.prepare(
    `SELECT name, head_commit_id, created_at, updated_at
       FROM deck_branch WHERE deck_id = ? ORDER BY name ASC`,
  ).bind(deckId).all<Omit<BranchRow, 'deck_id'>>();
  return c.json({
    branches: (rows.results ?? []).map(r => ({
      name: r.name, headCommitId: r.head_commit_id,
      shortHash: r.head_commit_id.slice(0, 7),
      isActive: r.name === (deck.active_branch ?? 'main'),
      createdAt: r.created_at, updatedAt: r.updated_at,
    })),
    activeBranch: deck.active_branch ?? 'main',
  });
});

// POST /api/decks/:id/branches — create a new branch
app.post('/api/decks/:id/branches', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);
  await ensureDeckBootstrapped(c.env.DB, deckId, userId);
  const body = await c.req.json().catch(() => ({})) as {
    name?: unknown; fromCommitId?: unknown;
  };
  const name = String(body.name ?? '').trim().slice(0, 100).replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!name) return c.json({ error: 'branch name required' }, 400);
  if (name === 'main') return c.json({ error: 'cannot create a branch named main' }, 400);
  const conflict = await c.env.DB.prepare(
    `SELECT name FROM deck_branch WHERE deck_id = ? AND name = ?`,
  ).bind(deckId, name).first();
  if (conflict) return c.json({ error: 'branch already exists' }, 409);
  let fromId = String(body.fromCommitId ?? '');
  if (!isValidUuid(fromId)) {
    const head = await c.env.DB.prepare(
      `SELECT head_commit_id FROM deck_branch WHERE deck_id = ? AND name = ?`,
    ).bind(deckId, deck.active_branch ?? 'main').first<{ head_commit_id: string }>();
    fromId = head?.head_commit_id ?? '';
  }
  if (!fromId) return c.json({ error: 'no source commit found' }, 400);
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare(
    `INSERT INTO deck_branch (deck_id, name, head_commit_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(deckId, name, fromId, now, now).run();
  return c.json({ name, headCommitId: fromId, shortHash: fromId.slice(0, 7), createdAt: now }, 201);
});

// DELETE /api/decks/:id/branches/:name — delete a branch
app.delete('/api/decks/:id/branches/:name', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId     = session.user.id;
  const deckId     = c.req.param('id');
  const branchName = c.req.param('name');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);
  if (branchName === (deck.active_branch ?? 'main'))
    return c.json({ error: 'cannot delete the active branch' }, 400);
  const count = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM deck_branch WHERE deck_id = ?`,
  ).bind(deckId).first<{ n: number }>();
  if ((count?.n ?? 0) <= 1) return c.json({ error: 'cannot delete the only branch' }, 400);
  const ex = await c.env.DB.prepare(
    `SELECT name FROM deck_branch WHERE deck_id = ? AND name = ?`,
  ).bind(deckId, branchName).first<{ name: string }>();
  if (!ex) return c.json({ error: 'branch not found' }, 404);
  await c.env.DB.prepare(
    `DELETE FROM deck_branch WHERE deck_id = ? AND name = ?`,
  ).bind(deckId, branchName).run();
  return c.json({ ok: true });
});

// POST /api/decks/:id/checkout — checkout a prior commit (creates new commit on active branch)
app.post('/api/decks/:id/checkout', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, text, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; text: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);
  const body = await c.req.json().catch(() => ({})) as { commitId?: unknown };
  const targetId = String(body.commitId ?? '');
  if (!targetId) return c.json({ error: 'commitId required' }, 400);
  const target = await c.env.DB.prepare(
    `SELECT id, decklist, message, content_hash FROM deck_commit WHERE id = ? AND deck_id = ?`,
  ).bind(targetId, deckId).first<{ id: string; decklist: string; message: string; content_hash: string }>();
  if (!target) return c.json({ error: 'commit not found' }, 404);
  const branch = deck.active_branch ?? 'main';
  const headBranch = await c.env.DB.prepare(
    `SELECT head_commit_id FROM deck_branch WHERE deck_id = ? AND name = ?`,
  ).bind(deckId, branch).first<{ head_commit_id: string }>();
  // 409 if already at that commit
  const head = headBranch ? await c.env.DB.prepare(
    `SELECT content_hash FROM deck_commit WHERE id = ?`,
  ).bind(headBranch.head_commit_id).first<{ content_hash: string }>() : null;
  if (head?.content_hash === target.content_hash)
    return c.json({ error: 'already at this commit' }, 409);
  const newId  = genUuid();
  const msg    = `Revert to ${target.id.slice(0, 7)}: ${target.message}`;
  const now    = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO deck_commit
         (id, deck_id, branch_name, parent_id, author_id, message, decklist, content_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(newId, deckId, branch, headBranch?.head_commit_id ?? null, userId, msg, target.decklist, target.content_hash, now),
    c.env.DB.prepare(
      `INSERT INTO deck_branch (deck_id, name, head_commit_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(deck_id, name) DO UPDATE SET head_commit_id = excluded.head_commit_id, updated_at = excluded.updated_at`,
    ).bind(deckId, branch, newId, now, now),
    c.env.DB.prepare(
      `UPDATE decks SET text = ?, updated_at = ? WHERE id = ?`,
    ).bind(target.decklist, now * 1000, deckId),
  ]);
  return c.json({ newCommitId: newId, shortHash: newId.slice(0, 7), message: msg, decklist: target.decklist });
});

// ── Deck Version History — Phase 2 ───────────────────────────────────────────
//
//   POST /api/decks/:id/results              → record a match result
//   GET  /api/decks/:id/commits/:cId/results → list results for a commit

// POST /api/decks/:id/results — record a match result on the active HEAD commit
app.post('/api/decks/:id/results', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const deck = await c.env.DB.prepare(
    `SELECT id, active_branch FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string; active_branch: string }>();
  if (!deck) return c.json({ error: 'deck not found' }, 404);

  const body = await c.req.json().catch(() => ({})) as {
    commitId?: unknown; outcome?: unknown;
    opponentArchetype?: unknown; matchDate?: unknown;
  };

  const outcome = String(body.outcome ?? '').toLowerCase();
  if (!['win', 'loss', 'draw'].includes(outcome)) {
    return c.json({ error: 'outcome must be win, loss, or draw' }, 400);
  }

  // Resolve commitId: use provided UUID or fall back to HEAD of active branch.
  let commitId = String(body.commitId ?? '');
  if (!isValidUuid(commitId)) {
    const branch = deck.active_branch ?? 'main';
    const head = await c.env.DB.prepare(
      `SELECT head_commit_id FROM deck_branch WHERE deck_id = ? AND name = ?`,
    ).bind(deckId, branch).first<{ head_commit_id: string }>();
    if (!head) return c.json({ error: 'no commits found on active branch' }, 404);
    commitId = head.head_commit_id;
  }

  // Verify the commit belongs to this deck.
  const commit = await c.env.DB.prepare(
    `SELECT id, content_hash FROM deck_commit WHERE id = ? AND deck_id = ?`,
  ).bind(commitId, deckId).first<{ id: string; content_hash: string }>();
  if (!commit) return c.json({ error: 'commit not found' }, 404);

  const matchDateRaw = body.matchDate != null ? parseInt(String(body.matchDate), 10) : null;
  const matchDate    = matchDateRaw && !isNaN(matchDateRaw) ? matchDateRaw : null;
  const opponent     = body.opponentArchetype
    ? String(body.opponentArchetype).slice(0, 100).trim()
    : null;

  const resultId = genUuid();
  const now      = Math.floor(Date.now() / 1000);

  await c.env.DB.prepare(
    `INSERT INTO deck_match_result
       (id, commit_id, content_hash, author_id, source, outcome,
        opponent_archetype, match_date, created_at)
     VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?)`,
  ).bind(resultId, commitId, commit.content_hash, userId, outcome, opponent, matchDate, now).run();

  // Return updated win-rate for this commit.
  const stats = await c.env.DB.prepare(
    `SELECT outcome, COUNT(*) AS n FROM deck_match_result WHERE commit_id = ? GROUP BY outcome`,
  ).bind(commitId).all<{ outcome: string; n: number }>();
  const agg: Record<string, number> = { win: 0, loss: 0, draw: 0 };
  for (const row of (stats.results ?? [])) agg[row.outcome] = row.n;

  return c.json({
    id: resultId, commitId, outcome,
    wins: agg.win, losses: agg.loss, draws: agg.draw,
  }, 201);
});

// GET /api/decks/:id/commits/:cId/results — list results for a specific commit
app.get('/api/decks/:id/commits/:cId/results', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  const cId    = c.req.param('cId');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);
  const commit = await c.env.DB.prepare(
    `SELECT id FROM deck_commit WHERE id = ? AND deck_id = ?`,
  ).bind(cId, deckId).first<{ id: string }>();
  if (!commit) return c.json({ error: 'commit not found' }, 404);

  const rows = await c.env.DB.prepare(
    `SELECT id, outcome, opponent_archetype, match_date, created_at
       FROM deck_match_result WHERE commit_id = ? ORDER BY created_at DESC`,
  ).bind(cId).all<{
    id: string; outcome: string; opponent_archetype: string | null;
    match_date: number | null; created_at: number;
  }>();

  const results = rows.results ?? [];
  const agg: Record<string, number> = { win: 0, loss: 0, draw: 0 };
  for (const r of results) agg[r.outcome] = (agg[r.outcome] ?? 0) + 1;

  return c.json({
    commitId: cId,
    results: results.map(r => ({
      id: r.id,
      outcome: r.outcome,
      opponentArchetype: r.opponent_archetype,
      matchDate: r.match_date,
      createdAt: r.created_at,
    })),
    wins:   agg.win,
    losses: agg.loss,
    draws:  agg.draw,
    total:  results.length,
  });
});

// GET /api/decks/:id/matchups — aggregate W/L/D by opponent across all commits
app.get('/api/decks/:id/matchups', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);

  const rows = await c.env.DB.prepare(
    `SELECT dmr.opponent_archetype, dmr.outcome, COUNT(*) AS n
       FROM deck_match_result dmr
       JOIN deck_commit dc ON dc.id = dmr.commit_id
      WHERE dc.deck_id = ? AND dmr.author_id = ?
      GROUP BY dmr.opponent_archetype, dmr.outcome`,
  ).bind(deckId, userId).all<{
    opponent_archetype: string | null; outcome: string; n: number;
  }>();

  // Aggregate into {opponent -> {wins, losses, draws}}
  const byOpponent: Record<string, {wins:number;losses:number;draws:number}> = {};
  for (const row of (rows.results ?? [])) {
    const key = row.opponent_archetype ?? '';
    if (!byOpponent[key]) byOpponent[key] = {wins:0,losses:0,draws:0};
    if (row.outcome === 'win')  byOpponent[key].wins  += row.n;
    if (row.outcome === 'loss') byOpponent[key].losses += row.n;
    if (row.outcome === 'draw') byOpponent[key].draws += row.n;
  }

  const matchups = Object.entries(byOpponent)
    .map(([opponent, agg]) => ({
      opponent: opponent || null,
      wins: agg.wins, losses: agg.losses, draws: agg.draws,
      total: agg.wins + agg.losses + agg.draws,
    }))
    .sort((a, b) => b.total - a.total);

  const totals = matchups.reduce(
    (acc, m) => ({
      wins:   acc.wins   + m.wins,
      losses: acc.losses + m.losses,
      draws:  acc.draws  + m.draws,
    }),
    { wins: 0, losses: 0, draws: 0 },
  );

  return c.json({ matchups, totals });
});

// GET /api/decks/:id/performance — W/L/D per commit on the active branch
//   Returns commits in chronological order so the frontend can plot evolution.
//   Commits with no recorded games still appear (wins=0, losses=0, draws=0).
app.get('/api/decks/:id/performance', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);

  const rows = await c.env.DB.prepare(`
    SELECT
      dc.id,
      dc.message,
      dc.created_at,
      COUNT(CASE WHEN dmr.outcome = 'win'  THEN 1 END) AS wins,
      COUNT(CASE WHEN dmr.outcome = 'loss' THEN 1 END) AS losses,
      COUNT(CASE WHEN dmr.outcome = 'draw' THEN 1 END) AS draws
    FROM deck_commit dc
    LEFT JOIN deck_match_result dmr
      ON dmr.commit_id = dc.id
    WHERE dc.deck_id = ?
      AND dc.branch_name = (
        SELECT active_branch FROM decks WHERE id = ?
      )
    GROUP BY dc.id, dc.message, dc.created_at
    ORDER BY dc.created_at ASC
  `).bind(deckId, deckId).all<{
    id: string; message: string; created_at: number;
    wins: number; losses: number; draws: number;
  }>();

  const commits = (rows.results ?? []).map(r => ({
    id:         r.id,
    message:    r.message || 'Untitled commit',
    created_at: r.created_at,
    wins:       r.wins,
    losses:     r.losses,
    draws:      r.draws,
    total:      r.wins + r.losses + r.draws,
  }));

  return c.json({ commits });
});

// GET /api/decks/:id/results — recent match log, last 50 games across all commits
app.get('/api/decks/:id/results', async (c) => {
  const auth    = makeAuth(c.env);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session?.user) return c.json({ error: 'sign in first' }, 401);
  const userId = session.user.id;
  const deckId = c.req.param('id');
  if (!isValidUuid(deckId)) return c.json({ error: 'invalid deck id' }, 400);
  const own = await c.env.DB.prepare(
    `SELECT id FROM decks WHERE id = ? AND device_id = ?`,
  ).bind(deckId, userId).first<{ id: string }>();
  if (!own) return c.json({ error: 'deck not found' }, 404);

  const rows = await c.env.DB.prepare(`
    SELECT dmr.id, dmr.outcome, dmr.opponent_archetype,
           dmr.created_at, dc.id AS commit_id, dc.message AS commit_message
      FROM deck_match_result dmr
      JOIN deck_commit dc ON dc.id = dmr.commit_id
     WHERE dc.deck_id = ? AND dmr.author_id = ?
     ORDER BY dmr.created_at DESC
     LIMIT 50
  `).bind(deckId, userId).all<{
    id: string; outcome: string; opponent_archetype: string | null;
    created_at: number; commit_id: string; commit_message: string;
  }>();

  return c.json({
    results: (rows.results ?? []).map(r => ({
      id:                r.id,
      outcome:           r.outcome,
      opponentArchetype: r.opponent_archetype,
      createdAt:         r.created_at,
      commitId:          r.commit_id,
      commitMessage:     r.commit_message || 'Untitled commit',
    })),
  });
});

// GET /api/stats/archetypes
// Community archetype encounter stats. Aggregates opponent_archetype from
// all recorded match results across all users.  No auth required.
// Returns: { archetypes: [...], total_games: N }
//   archetype rows: { archetype, games, wins, losses, draws, win_rate }
// Limited to archetypes with >= 2 encounters to filter noise.
app.get('/api/stats/archetypes', async (c) => {
  const rows = await c.env.DB.prepare(`
    SELECT
      opponent_archetype            AS archetype,
      COUNT(*)                      AS games,
      SUM(CASE WHEN outcome = 'win'  THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
      SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END) AS draws
    FROM deck_match_result
    WHERE opponent_archetype IS NOT NULL
      AND TRIM(opponent_archetype) != ''
    GROUP BY opponent_archetype
    HAVING COUNT(*) >= 2
    ORDER BY games DESC
    LIMIT 15
  `).all<{
    archetype: string;
    games: number;
    wins: number;
    losses: number;
    draws: number;
  }>();

  const totalRow = await c.env.DB.prepare(`
    SELECT COUNT(*) AS total
    FROM deck_match_result
    WHERE opponent_archetype IS NOT NULL
      AND TRIM(opponent_archetype) != ''
  `).first<{ total: number }>();

  const archetypes = (rows.results ?? []).map(r => ({
    archetype: r.archetype,
    games:     r.games,
    wins:      r.wins,
    losses:    r.losses,
    draws:     r.draws,
    win_rate:  r.games > 0 ? Math.round((r.wins / r.games) * 100) : 0,
  }));

  return c.json({
    archetypes,
    total_games: totalRow?.total ?? 0,
  });
});

// ── Default export with both fetch (HTTP) and scheduled (cron) ────────────────

export default {
  fetch: app.fetch,

  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    console.log('[cron] starting daily card cache sync + probe');
    try {
      await runCardCacheSync(env.DB);
    } catch (err) {
      console.error('[cron] card cache sync failed:', err);
    }
    if (env.GATEWAY_TOKEN) {
      try {
        await runSetProbes(env.DB, env.GATEWAY_TOKEN);
      } catch (err) {
        console.error('[cron] set probe failed:', err);
      }
    }
    console.log('[cron] done');
  },
};
