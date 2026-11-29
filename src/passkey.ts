// Passkey (WebAuthn / FIDO2) registration and authentication.
//
// Uses @simplewebauthn/server for challenge generation and assertion
// verification. Credentials and challenges are stored in D1.
//
// Flow:
//   Registration:
//     1. POST /api/passkey/register-options  → challenge + options
//     2. Browser calls navigator.credentials.create()
//     3. POST /api/passkey/register  → verify + store credential
//
//   Authentication:
//     1. POST /api/passkey/auth-options  → challenge + options
//     2. Browser calls navigator.credentials.get()
//     3. POST /api/passkey/authenticate  → verify + return user_id
//        (caller creates a better-auth session for the user)

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
} from '@simplewebauthn/types';

export type PasskeyEnv = {
  DB: D1Database;
  WEBAUTHN_RPID?: string;
};

const DEFAULT_RPID   = 'prmichaelsen.github.io';
const DEFAULT_ORIGIN = 'https://prmichaelsen.github.io';
const CHALLENGE_TTL  = 5 * 60 * 1000; // 5 minutes in ms

function getRpId(env: PasskeyEnv): string {
  return env.WEBAUTHN_RPID ?? DEFAULT_RPID;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function uint8ToBase64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function base64urlToUint8(s: string): Uint8Array<ArrayBuffer> {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/')
    .padEnd(s.length + (4 - s.length % 4) % 4, '=');
  const binary = atob(padded);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
  return arr;
}

function decodeClientDataJSON(b64: string): { challenge: string } {
  const json = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(json) as { challenge: string };
}

// ── Challenge helpers ─────────────────────────────────────────────────────────

async function storeChallenge(
  db: D1Database,
  challenge: string,
  userId: string | null,
): Promise<void> {
  const now     = Date.now();
  const expires = now + CHALLENGE_TTL;
  await db.prepare(
    `INSERT INTO webauthn_challenges (id, user_id, created_at, expires_at)
     VALUES (?, ?, ?, ?)`
  ).bind(challenge, userId, now, expires).run();
}

async function consumeChallenge(
  db: D1Database,
  challenge: string,
): Promise<{ user_id: string | null } | null> {
  const now = Date.now();
  const row = await db.prepare(
    `SELECT user_id FROM webauthn_challenges
     WHERE id = ? AND expires_at > ?`
  ).bind(challenge, now).first<{ user_id: string | null }>();

  if (!row) return null;

  // Consume immediately (one-time use)
  await db.prepare(
    `DELETE FROM webauthn_challenges WHERE id = ?`
  ).bind(challenge).run();

  return row;
}

// ── Registration ──────────────────────────────────────────────────────────────

export async function handleRegisterOptions(
  db: D1Database,
  env: PasskeyEnv,
  userId: string,
  usernameStr: string,
): Promise<Response> {
  // Existing passkeys for this user (to exclude)
  const existing = await db.prepare(
    `SELECT id FROM passkeys WHERE user_id = ?`
  ).bind(userId).all<{ id: string }>();

  const excludeCredentials = (existing.results ?? []).map(r => ({
    id: r.id,
    type: 'public-key' as const,
  }));

  const options = await generateRegistrationOptions({
    rpName: 'Spellscape',
    rpID: getRpId(env),
    userName: usernameStr,
    userID: new TextEncoder().encode(userId) as Uint8Array<ArrayBuffer>,
    attestationType: 'none',
    excludeCredentials,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'required',
      // No authenticatorAttachment restriction: lets Windows show "Use a
      // phone or tablet" (QR cross-device) in addition to Windows Hello,
      // and lets iOS users add a passkey from a Windows laptop via QR scan.
    },
  });

  // Store challenge keyed to userId
  await storeChallenge(db, options.challenge, userId);

  return Response.json({ options });
}

export async function handleRegister(
  db: D1Database,
  env: PasskeyEnv,
  userId: string,
  body: { credential: RegistrationResponseJSON; name?: string },
): Promise<Response> {
  const { credential, name } = body;

  // Decode challenge from clientDataJSON
  const clientData = decodeClientDataJSON(credential.response.clientDataJSON);
  const challenge = clientData.challenge;

  // Retrieve and consume challenge
  const challengeRow = await consumeChallenge(db, challenge);
  if (!challengeRow) {
    return Response.json({ error: 'challenge expired or not found' }, { status: 400 });
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: credential,
      expectedChallenge: challenge,
      expectedOrigin: DEFAULT_ORIGIN,
      expectedRPID: getRpId(env),
      requireUserVerification: true,
    });
  } catch (e) {
    return Response.json({ error: 'verification failed', detail: String(e) }, { status: 400 });
  }

  if (!verification.verified || !verification.registrationInfo) {
    return Response.json({ error: 'not verified' }, { status: 400 });
  }

  const { credential: cred, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;

  // cred.id is already a base64url string; cred.publicKey is Uint8Array_
  const credentialIdB64 = cred.id;
  const publicKeyB64    = uint8ToBase64url(cred.publicKey);

  const now = Date.now();
  await db.prepare(
    `INSERT OR REPLACE INTO passkeys
       (id, user_id, public_key, counter, device_type, backed_up, transports, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    credentialIdB64,
    userId,
    publicKeyB64,
    cred.counter,
    credentialDeviceType,
    credentialBackedUp ? 1 : 0,
    JSON.stringify(cred.transports ?? []),
    name ?? null,
    now,
  ).run();

  return Response.json({ ok: true });
}

// ── Authentication ────────────────────────────────────────────────────────────

export async function handleAuthOptions(
  db: D1Database,
  env: PasskeyEnv,
): Promise<Response> {
  const options = await generateAuthenticationOptions({
    rpID: getRpId(env),
    userVerification: 'required',
    // No allowCredentials: resident keys; browser shows available passkeys
  });

  await storeChallenge(db, options.challenge, null);

  return Response.json({ options });
}

export async function handleAuthenticate(
  db: D1Database,
  env: PasskeyEnv,
  body: { credential: AuthenticationResponseJSON },
): Promise<{ userId: string } | Response> {
  const { credential } = body;

  // Credential ID is in credential.id (base64url string)
  const credentialId = credential.id;

  // Find the passkey in D1
  const passkeyRow = await db.prepare(
    `SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE id = ?`
  ).bind(credentialId).first<{
    id: string;
    user_id: string;
    public_key: string;
    counter: number;
    transports: string;
  }>();

  if (!passkeyRow) {
    return Response.json({ error: 'passkey not found' }, { status: 401 });
  }

  // Retrieve and consume challenge
  const clientData = decodeClientDataJSON(credential.response.clientDataJSON);
  const challenge = clientData.challenge;

  const challengeRow = await consumeChallenge(db, challenge);
  if (!challengeRow) {
    return Response.json({ error: 'challenge expired or not found' }, { status: 400 });
  }

  let verification;
  try {
    const transports: AuthenticatorTransportFuture[] =
      JSON.parse(passkeyRow.transports ?? '[]');

    verification = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge: challenge,
      expectedOrigin: DEFAULT_ORIGIN,
      expectedRPID: getRpId(env),
      requireUserVerification: true,
      credential: {
        id: passkeyRow.id,
        publicKey: base64urlToUint8(passkeyRow.public_key),
        counter: passkeyRow.counter,
        transports,
      },
    });
  } catch (e) {
    return Response.json({ error: 'verification failed', detail: String(e) }, { status: 401 });
  }

  if (!verification.verified) {
    return Response.json({ error: 'not verified' }, { status: 401 });
  }

  // Update counter and last_used
  const usedAt = Date.now();
  await db.prepare(
    `UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?`
  ).bind(verification.authenticationInfo.newCounter, usedAt, passkeyRow.id).run();

  return { userId: passkeyRow.user_id };
}
