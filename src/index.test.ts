/**
 * API regression tests for spellscape-api.
 *
 * These tests run with `npm test` (vitest) and are
 * CI-safe — no live Cloudflare or Anthropic calls needed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(join(__dirname, 'index.ts'), 'utf8');

// ── tool_choice regression ─────────────────────────────────────────────────
//
// claude-opus-5-5 rejects `tool_choice` with type "tool" or "any":
//   400 invalid_request_error 'tool_choice: type "tool" and "any" are not
//   supported for this model.'
//
// The correct approach for guaranteed JSON output on this model is
// `output_config.format.type = "json_schema"`.  Any reintroduction of
// forced tool_choice will break every /api/ai/search call in production.

// ── P9 rate-limit coverage ─────────────────────────────────────────────────
//
// Every AI route must have all required server-side limits in place before
// P9 is promoted to DEFAULT_PHASE.  These tests pin the KV key patterns
// and constant names so they cannot be silently removed.

describe('P9 AI rate limits — required caps present in source', () => {
  it('defines MONTHLY_LIMIT_USD', () => {
    expect(src).toContain('MONTHLY_LIMIT_USD');
  });

  it('defines DAILY_GLOBAL_USD cost cap', () => {
    expect(src).toContain('DAILY_GLOBAL_USD');
  });

  it('defines DECK_GEN_DAILY_LIMIT = 3', () => {
    expect(src).toContain('DECK_GEN_DAILY_LIMIT  = 3');
  });

  it('defines SEARCH_DAILY_LIMIT = 10', () => {
    expect(src).toContain('SEARCH_DAILY_LIMIT    = 10');
  });

  it('tracks per-user daily search count in KV (ai:search: prefix)', () => {
    expect(src).toContain('ai:search:');
  });

  it('tracks deck-gen count in KV (ai:deck-gen: prefix)', () => {
    expect(src).toContain('ai:deck-gen:');
  });

  it('tracks global daily cost in KV (ai:daily: prefix)', () => {
    expect(src).toContain('ai:daily:');
  });

  it('requires auth on /api/ai/search (session check present)', () => {
    // The route must check session before proceeding
    const searchSection = src.slice(src.indexOf("app.post('/api/ai/search'"));
    const nextRoute = searchSection.indexOf("app.post", 1);
    const routeBody = nextRoute > 0 ? searchSection.slice(0, nextRoute) : searchSection.slice(0, 2000);
    expect(routeBody).toContain('sign in to use AI search');
  });

  it('requires allowlist on /api/ai/search', () => {
    const searchSection = src.slice(src.indexOf("app.post('/api/ai/search'"));
    const nextRoute = searchSection.indexOf("app.post", 1);
    const routeBody = nextRoute > 0 ? searchSection.slice(0, nextRoute) : searchSection.slice(0, 2000);
    expect(routeBody).toContain('ai_allowlist');
  });
});

describe('AI request payload — no forbidden tool_choice', () => {
  it('does not contain tool_choice with type "tool"', () => {
    // Match: tool_choice.*type.*["\'"]tool["\']
    const pattern = /tool_choice\s*[:=][\s\S]{0,120}['"]tool['"]/;
    expect(
      pattern.test(src),
      'Found tool_choice with type "tool" in src/index.ts — this model does not support it',
    ).toBe(false);
  });

  it('does not contain tool_choice with type "any"', () => {
    const pattern = /tool_choice\s*[:=][\s\S]{0,120}['"]any['"]/;
    expect(
      pattern.test(src),
      'Found tool_choice with type "any" in src/index.ts — this model does not support it',
    ).toBe(false);
  });

  it('uses output_config.format.json_schema for structured AI output', () => {
    expect(
      src,
      'Expected output_config with json_schema to be present in src/index.ts',
    ).toContain('json_schema');
  });
});
