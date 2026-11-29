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
//
//   POST   /api/ai/search                     → AI card search (key pending)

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
};

const ALLOWED_ORIGINS = [
  'https://prmichaelsen.github.io',
  'http://localhost:8742',
  'http://127.0.0.1:8742',
];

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
  const cookieValue = `better-auth.session_token=${sessionToken}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=${30*24*60*60}`;
  return c.json(
    { ok: true, userId: userRow.id, name: userRow.name },
    200,
    { 'Set-Cookie': cookieValue },
  );
});

// ── AI search (coming soon until anthropic.api_key is wired) ─────────────────

app.post('/api/ai/search', async (c) => {
  return c.json({
    coming_soon: true,
    message: 'AI search is coming soon.',
  }, 503);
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
