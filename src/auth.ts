// better-auth setup for spellscape-api.
//
// Auth modes:
//   * passkeys (WebAuthn, Face ID / Touch ID) — primary login
//   * username + password — optional fallback
//   * No email at all (no magic links, no verification or reset emails)
//   * No Google / GitHub OAuth
//
// Lessons applied:
//   lesson.better-auth-validate-schema-d1-sqlite-auth~5a9def6f:
//     advanced.database.validateSchema: false avoids D1 SQLITE_AUTH
//     on PRAGMA calls from Kysely introspector.

import { betterAuth } from 'better-auth';
import { username, bearer } from 'better-auth/plugins';
import { CamelCasePlugin, Kysely } from 'kysely';
import { D1Dialect } from 'kysely-d1';

export type Env = {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
};

const TRUSTED_ORIGINS = [
  'https://prmichaelsen.github.io',
  'http://localhost:8742',
  'http://127.0.0.1:8742',
];

// Called once per request because env.DB is per-request.
export function makeAuth(env: Env) {
  return betterAuth({
    database: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: new Kysely<any>({
        dialect: new D1Dialect({ database: env.DB }),
        // D1 schema uses snake_case column names (email_verified, created_at,
        // etc.). CamelCasePlugin maps better-auth's camelCase queries to the
        // correct column names automatically.
        plugins: [new CamelCasePlugin()],
      }),
      type: 'sqlite' as const,
    },
    advanced: {
      // D1 rejects PRAGMA table_info() calls; disable schema validation.
      database: { validateSchema: false },
    },
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: TRUSTED_ORIGINS,
    plugins: [
      // username plugin: register/sign-in with username + password.
      // No email required.
      username(),
      // bearer plugin: accept Authorization: Bearer <token> in addition to
      // cookies. Required for cross-origin SPA on iOS Safari (ITP blocks
      // third-party cookies from prmichaelsen.github.io → workers.dev).
      bearer(),
    ],
    // Registration uses /sign-up/email with a synthetic .invalid address
    // (e.g. username@users.spellscape.invalid — the .invalid TLD guarantees
    // it is never deliverable). No verification emails are sent.
    // Passkey sign-in is handled by our custom /api/passkey/* routes.
    // After passkey verification we call better-auth's internal session
    // creation to issue a cookie, so the client uses one unified session
    // mechanism for both paths.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    // Cross-origin SPA on GitHub Pages — allow cookie access from
    // prmichaelsen.github.io even though the API is on workers.dev.
    session: {
      expiresIn: 60 * 60 * 24 * 30,       // 30 days
      updateAge: 60 * 60 * 24,             // refresh if older than 1 day
    },
  });
}

export type Auth = ReturnType<typeof makeAuth>;
