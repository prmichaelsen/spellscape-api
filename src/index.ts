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

// ── Caps ──────────────────────────────────────────────────────────────────────
const MONTHLY_LIMIT_USD = 1.00;   // per user per month
const DAILY_GLOBAL_USD  = 3.00;   // across all users per day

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

// ── AI search ─────────────────────────────────────────────────────────────────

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
  const body = await c.req.json() as { query?: unknown };
  const query = String(body.query ?? '').trim().slice(0, 500);
  if (!query) {
    return c.json({ error: 'query is required' }, 400);
  }

  // 6. Call Claude via gateway
  const aiPayload = {
    model: 'claude-opus-5-5',
    max_tokens: 300,
    system: 'You translate natural-language Magic: The Gathering card descriptions into Scryfall search syntax. Reply ONLY with valid JSON: {"scryfall_query":"...","explanation":"..."}. Keep explanation under 60 words.',
    messages: [{ role: 'user', content: query }],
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

  // 7. Extract text content
  const textBlock = aiBody.content?.find(b => b.type === 'text');
  const rawText = textBlock?.text ?? '';
  let scryfall_query = '';
  let explanation = '';
  try {
    // The model might wrap in markdown code fences
    const jsonStr = rawText.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
    const parsed = JSON.parse(jsonStr) as { scryfall_query?: string; explanation?: string };
    scryfall_query = String(parsed.scryfall_query ?? '').trim();
    explanation    = String(parsed.explanation    ?? '').trim();
  } catch {
    // Fallback: use raw text as explanation
    explanation = rawText.slice(0, 200);
  }

  if (!scryfall_query) {
    return c.json({ error: 'AI could not translate that query. Try rephrasing.' }, 422);
  }

  // 8. Compute cost and update usage
  const usage = aiBody.usage ?? {};
  const costUsd = computeCostUsd({
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
  });
  const now = Date.now();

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
    costUsd, now,
  ).run();

  // Update global daily cap in KV (best-effort)
  const newDayTotal = dayTotal + costUsd;
  await c.env.AI_KV.put(dayKey, String(newDayTotal), { expirationTtl: 86400 * 2 });

  // Fetch updated monthly usage for the response
  const updatedUsage = await c.env.DB.prepare(
    `SELECT cost_usd, request_count FROM ai_usage WHERE username = ? AND month = ?`
  ).bind(username, month).first<{ cost_usd: number; request_count: number }>();

  return c.json({
    scryfall_query,
    explanation,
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

export default app;
