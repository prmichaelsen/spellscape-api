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
//   GET    /api/ai/usage                      → current user's AI usage this month
//
//   GET    /api/admin/ai-allowlist            → list allowlist (ADMIN_SECRET)
//   POST   /api/admin/ai-allowlist            → add/remove username (ADMIN_SECRET)
//   POST   /api/admin/sync                    → trigger card cache sync + set probes (ADMIN_SECRET)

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
const MONTHLY_LIMIT_USD = 1.00;   // per user per month
const DAILY_GLOBAL_USD  = 3.00;   // across all users per day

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
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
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
  const body = await c.req.json();
  const result = await handleAuthenticate(c.env.DB, c.env, body);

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
  let sql = `
    SELECT id, name, mana_cost, type_line, oracle_text, color_identity, legalities
    FROM cards_cache
    WHERE set_code IN (${setPh})
  `;
  const bindings: (string | number)[] = [...setCodes];

  if (format && format !== 'any') {
    // legalities is JSON; filter via LIKE for performance (not exact, but fast enough)
    sql += ` AND legalities LIKE ?`;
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

  // 3. Check global daily cap (KV)
  const dayKey = `ai:daily:${currentDate()}`;
  const dayTotal = parseFloat((await c.env.AI_KV.get(dayKey)) ?? '0');
  if (dayTotal >= DAILY_GLOBAL_USD) {
    return c.json({
      error: 'AI search is temporarily unavailable — daily limit reached. Try again tomorrow.',
    }, 429);
  }

  // 4. Check per-user monthly cap
  const month = currentMonth();
  const userUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();
  if ((userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD) {
    return c.json({
      error: `Monthly AI limit reached ($${MONTHLY_LIMIT_USD.toFixed(2)}). Resets next month.`,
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
  const systemPrompt =
    'You are a Magic: The Gathering deck-building expert. ' +
    'The user describes cards they want to find. Recommend up to 20 real MTG cards that fit. ' +
    'Use exact Oracle card names. Only recommend cards that exist. ' +
    'Respect the requested format legality. ' +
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

  // Update global daily cap in KV (best-effort)
  const newDayTotal = dayTotal + costUsd;
  await c.env.AI_KV.put(dayKey, String(newDayTotal), { expirationTtl: 86400 * 2 });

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
      monthly_limit_usd:     MONTHLY_LIMIT_USD,
      requests_this_month:   updatedUsage?.request_count ?? 1,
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

  return c.json({
    username,
    month,
    cost_usd_this_month: Math.round((row?.cost_usd ?? 0) * 1_000_000) / 1_000_000,
    monthly_limit_usd:   MONTHLY_LIMIT_USD,
    requests_this_month: row?.request_count ?? 0,
    ai_enabled:          !!allowed,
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
    `SELECT id, name, updated_at FROM decks WHERE device_id = ? ORDER BY updated_at DESC LIMIT 100`
  ).bind(resolvedId).all<{ id: string; name: string; updated_at: number }>();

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
