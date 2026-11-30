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
