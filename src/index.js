'use strict';

// Spellscape API — Cloudflare Worker + D1
// Routes:
//   POST /devices                         → create or return device
//   GET  /collection/:device_id           → list owned card names
//   POST /collection/:device_id           → sync owned cards (body: {cards: ["Name1",…]})
//   GET  /decks/:device_id                → list decks (name, id, updated_at)
//   POST /decks/:device_id                → save/update deck (body: {id?, name, text})
//   DELETE /decks/:device_id/:deck_id     → delete a deck
//   POST /link/create/:device_id          → generate 6-char link code
//   POST /link/join/:device_id            → join via link code (body: {code})

const ALLOWED_ORIGINS = [
  'https://prmichaelsen.github.io',
  'http://localhost:8742',
  'http://127.0.0.1:8742',
];

function corsHeaders(req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin':  allowed,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age':       '86400',
  };
}

function json(data, status = 200, req = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(req ? corsHeaders(req) : {}),
    },
  });
}

function err(msg, status = 400, req = null) {
  return json({ error: msg }, status, req);
}

// Generate a random hex string of `len` chars
function randomHex(len) {
  const arr = new Uint8Array(Math.ceil(len / 2));
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('').slice(0, len);
}

// Generate a random 6-char uppercase alphanumeric link code
function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0O1I
  let s = '';
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  for (const b of arr) s += chars[b % chars.length];
  return s;
}

// Canonical device_id format: 16 lowercase hex chars
function isValidDeviceId(id) {
  return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
}

function isValidUuid(id) {
  return typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

// ── Route handlers ────────────────────────────────────────────────────────────

async function handleCreateDevice(req, env) {
  const now = Date.now();
  let deviceId;

  // If client suggests an ID (e.g. re-registering), use it; else create
  try {
    const body = await req.json().catch(() => ({}));
    deviceId = body.device_id;
  } catch (_) { /* ignore */ }

  if (!deviceId || !isValidDeviceId(deviceId)) {
    deviceId = randomHex(16);
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  return json({ device_id: deviceId }, 200, req);
}

async function handleGetCollection(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);

  // Resolve linked device if any
  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();

  const resolvedId = device?.linked_to || deviceId;

  const rows = await env.DB.prepare(
    `SELECT card_name FROM cards_owned WHERE device_id = ? ORDER BY created_at ASC`
  ).bind(resolvedId).all();

  return json({ device_id: resolvedId, cards: rows.results.map(r => r.card_name) }, 200, req);
}

async function handleSyncCollection(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);

  let body;
  try { body = await req.json(); }
  catch (_) { return err('invalid JSON', 400, req); }

  const cards = body.cards;
  if (!Array.isArray(cards)) return err('cards must be an array', 400, req);
  if (cards.length > 50000) return err('too many cards', 400, req);

  const now = Date.now();

  // Ensure device exists
  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  // Resolve linked device
  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();
  const resolvedId = device?.linked_to || deviceId;

  // Replace collection: delete all, re-insert
  await env.DB.prepare(`DELETE FROM cards_owned WHERE device_id = ?`).bind(resolvedId).run();

  if (cards.length > 0) {
    // Batch insert in chunks of 100
    const clean = cards.map(c => String(c).slice(0, 200)).filter(Boolean);
    for (let i = 0; i < clean.length; i += 100) {
      const chunk = clean.slice(i, i + 100);
      const placeholders = chunk.map(() => '(?, ?, ?)').join(', ');
      const values = chunk.flatMap(name => [resolvedId, name, now]);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO cards_owned (device_id, card_name, created_at) VALUES ${placeholders}`
      ).bind(...values).run();
    }
  }

  return json({ ok: true, count: cards.length }, 200, req);
}

async function handleGetDeck(req, env, deviceId, deckId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);
  if (!isValidUuid(deckId)) return err('invalid deck_id', 400, req);

  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();
  const resolvedId = device?.linked_to || deviceId;

  const row = await env.DB.prepare(
    `SELECT id, name, text, updated_at FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, resolvedId).first();

  if (!row) return err('deck not found', 404, req);
  return json(row, 200, req);
}

async function handleListDecks(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);

  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();
  const resolvedId = device?.linked_to || deviceId;

  const rows = await env.DB.prepare(
    `SELECT id, name, updated_at FROM decks WHERE device_id = ? ORDER BY updated_at DESC LIMIT 100`
  ).bind(resolvedId).all();

  return json({ decks: rows.results }, 200, req);
}

async function handleSaveDeck(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);

  let body;
  try { body = await req.json(); }
  catch (_) { return err('invalid JSON', 400, req); }

  const name = String(body.name || '').trim().slice(0, 200);
  const text = String(body.text || '').trim().slice(0, 100000);
  if (!name) return err('name required', 400, req);
  if (!text) return err('text required', 400, req);

  const now = Date.now();

  // Ensure device exists
  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (id, created_at) VALUES (?, ?)`
  ).bind(deviceId, now).run();

  // Resolve linked device
  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();
  const resolvedId = device?.linked_to || deviceId;

  let deckId = body.id;
  if (!deckId || !isValidUuid(deckId)) {
    // Generate UUID v4
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    deckId = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }

  await env.DB.prepare(
    `INSERT INTO decks (id, device_id, name, text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, text=excluded.text, updated_at=excluded.updated_at`
  ).bind(deckId, resolvedId, name, text, now, now).run();

  return json({ ok: true, id: deckId }, 200, req);
}

async function handleDeleteDeck(req, env, deviceId, deckId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);
  if (!isValidUuid(deckId)) return err('invalid deck_id', 400, req);

  const device = await env.DB.prepare(
    `SELECT linked_to FROM devices WHERE id = ?`
  ).bind(deviceId).first();
  const resolvedId = device?.linked_to || deviceId;

  await env.DB.prepare(
    `DELETE FROM decks WHERE id = ? AND device_id = ?`
  ).bind(deckId, resolvedId).run();

  return json({ ok: true }, 200, req);
}

async function handleCreateLinkCode(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);
  const now = Date.now();
  const code = randomCode();
  const expires = now + 10 * 60 * 1000; // 10 min

  // Clean up expired codes
  await env.DB.prepare(`DELETE FROM link_codes WHERE expires_at < ?`).bind(now).run();

  await env.DB.prepare(
    `INSERT OR REPLACE INTO link_codes (code, device_id, created_at, expires_at) VALUES (?, ?, ?, ?)`
  ).bind(code, deviceId, now, expires).run();

  return json({ code, expires_at: expires }, 200, req);
}

async function handleJoinLink(req, env, deviceId) {
  if (!isValidDeviceId(deviceId)) return err('invalid device_id', 400, req);

  let body;
  try { body = await req.json(); }
  catch (_) { return err('invalid JSON', 400, req); }

  const code = String(body.code || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{6}$/.test(code)) return err('invalid code', 400, req);

  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT device_id FROM link_codes WHERE code = ? AND expires_at > ?`
  ).bind(code, now).first();

  if (!row) return err('code not found or expired', 404, req);

  const primaryId = row.device_id;
  if (primaryId === deviceId) return err('cannot link to yourself', 400, req);

  // Link this device to the primary device
  await env.DB.prepare(
    `UPDATE devices SET linked_to = ? WHERE id = ?`
  ).bind(primaryId, deviceId).run();

  // Transfer any existing collection from this device to primary
  const myCards = await env.DB.prepare(
    `SELECT card_name, created_at FROM cards_owned WHERE device_id = ?`
  ).bind(deviceId).all();

  for (const card of myCards.results) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO cards_owned (device_id, card_name, created_at) VALUES (?, ?, ?)`
    ).bind(primaryId, card.card_name, card.created_at).run();
  }
  await env.DB.prepare(`DELETE FROM cards_owned WHERE device_id = ?`).bind(deviceId).run();

  // Delete the used code
  await env.DB.prepare(`DELETE FROM link_codes WHERE code = ?`).bind(code).run();

  return json({ ok: true, linked_to: primaryId }, 200, req);
}

// ── Main router ───────────────────────────────────────────────────────────────

export default {
  async fetch(req, env) {
    // Preflight
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    const url     = new URL(req.url);
    const parts   = url.pathname.replace(/^\//, '').split('/');
    // parts[0] = resource, parts[1] = :id, parts[2] = :sub_id
    const resource = parts[0];
    const p1       = parts[1];
    const p2       = parts[2];

    try {
      if (resource === 'devices' && req.method === 'POST') {
        return handleCreateDevice(req, env);
      }
      if (resource === 'collection' && p1 && req.method === 'GET') {
        return handleGetCollection(req, env, p1);
      }
      if (resource === 'collection' && p1 && req.method === 'POST') {
        return handleSyncCollection(req, env, p1);
      }
      if (resource === 'decks' && p1 && !p2 && req.method === 'GET') {
        return handleListDecks(req, env, p1);
      }
      if (resource === 'decks' && p1 && p2 && req.method === 'GET') {
        return handleGetDeck(req, env, p1, p2);
      }
      if (resource === 'decks' && p1 && !p2 && req.method === 'POST') {
        return handleSaveDeck(req, env, p1);
      }
      if (resource === 'decks' && p1 && p2 && req.method === 'DELETE') {
        return handleDeleteDeck(req, env, p1, p2);
      }
      if (resource === 'link' && p1 === 'create' && p2 && req.method === 'POST') {
        return handleCreateLinkCode(req, env, p2);
      }
      if (resource === 'link' && p1 === 'join' && p2 && req.method === 'POST') {
        return handleJoinLink(req, env, p2);
      }

      return err('not found', 404, req);
    } catch (e) {
      console.error(e);
      return err('internal error', 500, req);
    }
  },
};
