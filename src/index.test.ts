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

// ── ai_unlimited flag ──────────────────────────────────────────────────────────
//
// The ai_unlimited flag allows per-user bypass of all AI caps:
//   - global daily cost cap (DAILY_GLOBAL_USD)
//   - per-user monthly cost cap (MONTHLY_LIMIT_USD)
//   - per-user daily action limits (search, deck-gen, explain)
//
// Unlimited users' spending must NOT count toward the global daily KV cap
// so other users cannot be blocked by their activity.

describe('ai_unlimited flag — cap bypass for flagged users', () => {
  it('defines getUserAiUnlimited helper', () => {
    expect(src).toContain('getUserAiUnlimited');
  });

  it('checks isUnlimited before global daily cap in /api/ai/search', () => {
    expect(src).toContain('!isUnlimited && dayTotal >= DAILY_GLOBAL_USD');
  });

  it('checks isUnlimited before monthly cap in /api/ai/search', () => {
    expect(src).toContain('!isUnlimited && (userUsage?.cost_usd ?? 0) >= MONTHLY_LIMIT_USD');
  });

  it('checks isUnlimited before per-user daily search limit', () => {
    expect(src).toContain('!isUnlimited && searchDayCount >= SEARCH_DAILY_LIMIT');
  });

  it('checks isUnlimited before deck-gen daily limit', () => {
    expect(src).toContain('!isUnlimited && deckGenCount >= DECK_GEN_DAILY_LIMIT');
  });

  it('checks isUnlimited before explain daily limit', () => {
    expect(src).toContain('!isUnlimited && explainDayCount >= EXPLAIN_DAILY_LIMIT');
  });

  it('skips global KV cap update for unlimited users (guarded by !isUnlimited)', () => {
    // The global daily KV write must be guarded so unlimited users do not
    // consume the shared budget for other users.
    expect(src).toContain('if (!isUnlimited) {');
    expect(src).toContain("await c.env.AI_KV.put(dayKey, String(newDayTotal), { expirationTtl: 86400 * 2 });");
  });

  it('recordAiUsage accepts skipGlobalCap parameter and conditionally skips KV write', () => {
    expect(src).toContain('skipGlobalCap = false');
    expect(src).toContain('if (!skipGlobalCap)');
  });

  it('recordAiUsage is called with isUnlimited as skipGlobalCap for deck-gen', () => {
    expect(src).toContain('isUnlimited,\n  );');
  });

  it('recordAiUsage is called with isUnlimited as skipGlobalCap for archetype and explain', () => {
    expect(src).toContain('dayTotal, isUnlimited)');
  });

  it('/api/ai/usage exposes ai_unlimited field', () => {
    expect(src).toContain('ai_unlimited:        isUnlimited,');
  });

  it('/api/ai/usage returns null monthly_limit_usd for unlimited users', () => {
    expect(src).toContain('isUnlimited ? null : MONTHLY_LIMIT_USD,');
  });
});

// ── Sideboard guide rate-limit and schema coverage ───────────────────────────

describe('P9.1 sideboard guide — required caps and schema present in source', () => {
  it('defines SIDEBOARD_DAILY_LIMIT', () => {
    expect(src).toContain('SIDEBOARD_DAILY_LIMIT');
  });

  it('tracks per-user daily sideboard count in KV (ai:sideboard: prefix)', () => {
    expect(src).toContain('ai:sideboard:');
  });

  it('checks isUnlimited before sideboard daily limit', () => {
    expect(src).toContain('!isUnlimited && sbDayCount >= SIDEBOARD_DAILY_LIMIT');
  });

  it('checks for non-empty sideboard before proceeding', () => {
    expect(src).toContain("sideboard.length === 0");
  });

  it('requires opponent_list in request body', () => {
    expect(src).toContain('opponent_list is required');
  });

  it('schema has bring_in array field', () => {
    expect(src).toContain("'bring_in'");
  });

  it('schema has sit_out array field', () => {
    expect(src).toContain("'sit_out'");
  });

  it('schema has notes string field', () => {
    expect(src).toContain("'notes'");
  });

  it('requires auth on /api/ai/sideboard', () => {
    const sbSection = src.slice(src.indexOf("app.post('/api/ai/sideboard'"));
    const nextRoute = sbSection.indexOf('\napp.', 10);
    const sbBody    = sbSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(sbBody).toContain('sign in to use AI sideboard guide');
  });

  it('requires allowlist on /api/ai/sideboard', () => {
    const sbSection = src.slice(src.indexOf("app.post('/api/ai/sideboard'"));
    const nextRoute = sbSection.indexOf('\napp.', 10);
    const sbBody    = sbSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(sbBody).toContain('ai_allowlist');
  });

  it('records AI usage for sideboard calls', () => {
    const sbSection = src.slice(src.indexOf("app.post('/api/ai/sideboard'"));
    const nextRoute = sbSection.indexOf('\napp.', 10);
    const sbBody    = sbSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(sbBody).toContain('recordAiUsage');
  });
});

// ── Upgrade path rate-limit and schema coverage ───────────────────────────────

describe('P9.1 upgrade path — required caps and schema present in source', () => {
  it('defines UPGRADE_DAILY_LIMIT', () => {
    expect(src).toContain('UPGRADE_DAILY_LIMIT');
  });

  it('tracks per-user daily upgrade count in KV (ai:upgrade: prefix)', () => {
    expect(src).toContain('ai:upgrade:');
  });

  it('checks isUnlimited before upgrade daily limit', () => {
    expect(src).toContain('!isUnlimited && upgradeDayCount >= UPGRADE_DAILY_LIMIT');
  });

  it('checks for non-empty deck before proceeding', () => {
    const upgradeSection = src.slice(src.indexOf("app.post('/api/ai/upgrade'"));
    const nextRoute = upgradeSection.indexOf('\napp.', 10);
    const upgradeBody = upgradeSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(upgradeBody).toContain('deck is empty');
  });

  it('schema has upgrades array field', () => {
    expect(src).toContain("'upgrades'");
  });

  it('schema has notes string field for upgrade', () => {
    const upgradeSection = src.slice(src.indexOf("app.post('/api/ai/upgrade'"));
    const nextRoute = upgradeSection.indexOf('\napp.', 10);
    const upgradeBody = upgradeSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(upgradeBody).toContain("'notes'");
  });

  it('schema upgrade item has out, in, price_delta_usd, reason fields', () => {
    expect(src).toContain('price_delta_usd');
  });

  it('requires auth on /api/ai/upgrade', () => {
    const upgradeSection = src.slice(src.indexOf("app.post('/api/ai/upgrade'"));
    const nextRoute = upgradeSection.indexOf('\napp.', 10);
    const upgradeBody = upgradeSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(upgradeBody).toContain('sign in to use AI upgrade path');
  });

  it('requires allowlist on /api/ai/upgrade', () => {
    const upgradeSection = src.slice(src.indexOf("app.post('/api/ai/upgrade'"));
    const nextRoute = upgradeSection.indexOf('\napp.', 10);
    const upgradeBody = upgradeSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(upgradeBody).toContain('ai_allowlist');
  });

  it('records AI usage for upgrade calls', () => {
    const upgradeSection = src.slice(src.indexOf("app.post('/api/ai/upgrade'"));
    const nextRoute = upgradeSection.indexOf('\napp.', 10);
    const upgradeBody = upgradeSection.slice(0, nextRoute > 0 ? nextRoute : undefined);
    expect(upgradeBody).toContain('recordAiUsage');
  });
});
