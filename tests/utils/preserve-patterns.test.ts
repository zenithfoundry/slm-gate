/**
 * @fileoverview The built-in preserve patterns decide which lines are never shortened. The distiller tests
 * every line against every pattern, so a pattern must stay linear in the line's length: a one-line 100 KB
 * tool result once froze the gate for seconds on a requirement-keyword pattern that began with `.*`.
 */
import { describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG: {} }));

const { BUILTIN_PATTERNS } = await import('../../src/utils/preserve-patterns.js');

/** The question the distiller asks of each line (src/utils/elision.ts). */
const isProtected = (line: string): boolean => BUILTIN_PATTERNS.some(p => p.test(line));

describe('BUILTIN_PATTERNS requirement keywords', () => {
  it.each([
    ['keyword at the start', 'MUST keep the frontmatter block', true],
    ['keyword in the middle', 'The reviewer SHALL approve each change', true],
    ['keyword at the end', 'Treat this step as MANDATORY', true],
    ['two-word keyword in lower case', 'you should not skip the review', true],
    ['keyword in mixed case', 'Always ask before deleting', true],
    ['keyword inside a longer word (no word boundary, as before)', 'Pass the mustard please', true],
    ['no keyword', 'Plain prose about the weather today', false],
    ['no keyword, lower case', 'a calm sentence with no rule in it', false],
  ])('%s: %j is protected = %s', (_label, line, expected) => {
    expect(isProtected(line)).toBe(expected);
  });

  it('tests a 200 KB line with no keyword in well under a second', () => {
    const line = 'x'.repeat(200_000);
    const start = performance.now();
    expect(isProtected(line)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
