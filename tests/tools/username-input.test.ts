/**
 * @fileoverview Tests for the HN account-name input schema `hn_get_user` and `hn_search_content` share.
 * @module tests/tools/username-input.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  firebaseUsernameInput,
  USERNAME_WHITESPACE_MESSAGE,
  usernameInput,
} from '@/mcp-server/tools/username-input.js';
import { expectLinearCpu } from '../helpers/cpu-time.js';

const schema = usernameInput('pass an HN username.');
const firebaseSchema = firebaseUsernameInput('pass an HN username.');

/** The messages a rejected `input` carries. */
function messagesFor(input: string, target = schema): string[] {
  const parsed = target.safeParse(input);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe('usernameInput', () => {
  it.each([
    ['a bare name', 'pg', 'pg'],
    ['a handle', '@pg', 'pg'],
    ['a handle inside whitespace', ' @pg ', 'pg'],
    ['a tab and a newline around the name', '\tpg\n', 'pg'],
    ['a no-break space around the name', '\u{00A0}pg\u{00A0}', 'pg'],
    ['dashes and underscores', 'a-b_c', 'a-b_c'],
    ['only the first of two leading @', '@@pg', '@pg'],
    ['a trailing @', 'pg@', 'pg@'],
  ])('reads %s', (_label, input, expected) => {
    expect(schema.parse(input)).toBe(expected);
  });

  it.each([
    ['a space', 'Paul Graham'],
    ['a tab', 'paul\tgraham'],
    ['a newline', 'paul\ngraham'],
    ['a no-break space', 'paul\u{00A0}graham'],
    ['a space after the @', '@ pg'],
  ])('rejects a name holding %s', (_label, input) => {
    expect(messagesFor(input)).toEqual([USERNAME_WHITESPACE_MESSAGE]);
  });

  it.each([
    ['an empty string', ''],
    ['whitespace alone', ' \t\n'],
    ['an @ alone', '@'],
    ['an @ inside whitespace', ' @ '],
  ])('rejects %s as blank, naming both steps that emptied it', (_label, input) => {
    expect(messagesFor(input)).toEqual([
      'blank after trimming whitespace and a leading @ — pass an HN username.',
    ]);
  });

  it('completes the blank message with the recovery it is given', () => {
    const parsed = usernameInput('omit author to search all authors.').safeParse('@');
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
      'blank after trimming whitespace and a leading @ — omit author to search all authors.',
    ]);
  });

  it('advertises a string with minLength 1 and no pattern', () => {
    const { type, minLength, pattern } = z.toJSONSchema(schema) as Record<string, unknown>;
    expect({ type, minLength, pattern }).toEqual({
      type: 'string',
      minLength: 1,
      pattern: undefined,
    });
  });

  it('still accepts Firebase-forbidden punctuation and control chars for non-Firebase callers', () => {
    for (const input of ['a.b', 'a#b', 'a$b', 'a[b', 'a]b', 'a/b', 'a\u0000b', 'a\u007fb']) {
      expect(schema.parse(input)).toBe(input);
    }
  });

  it.each([
    ['a long run of spaces inside a name', (chars: number) => `a${' '.repeat(chars)}b`],
    ['a long run of @', (chars: number) => '@'.repeat(chars)],
    ['a long name with no whitespace', (chars: number) => 'a'.repeat(chars)],
    ['breaks throughout', (chars: number) => 'a \r\n'.repeat(Math.ceil(chars / 4))],
  ])(
    'stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: (input) => void schema.safeParse(input) });
    },
    120_000,
  );
});

describe('firebaseUsernameInput', () => {
  const nonWhitespaceControlCodes = [
    ...Array.from({ length: 0x09 }, (_, i) => i), // U+0000–U+0008
    ...Array.from({ length: 0x1f - 0x0e + 1 }, (_, i) => 0x0e + i), // U+000E–U+001F
    0x7f, // U+007F
  ];

  it.each([
    ['a bare name', 'pg', 'pg'],
    ['a padded bare name', ' pg ', 'pg'],
    ['a handle', '@pg', 'pg'],
    ['a handle inside whitespace', ' @pg ', 'pg'],
    ['a tab and a newline around the name', '\tpg\n', 'pg'],
    ['a no-break space around the name', '\u{00A0}pg\u{00A0}', 'pg'],
    ['mixed case', 'Animats', 'Animats'],
    ['dashes and underscores', 'a-b_c', 'a-b_c'],
    ['only the first of two leading @', '@@pg', '@pg'],
    ['a trailing @', 'pg@', 'pg@'],
    ['non-ASCII Unicode', 'café', 'café'],
    ['boundary neighbors around forbidden ranges', '!"%-0Z\\^~', '!"%-0Z\\^~'],
    ['U+0080 just above DEL', 'a\u0080b', 'a\u0080b'],
  ])('reads %s identically to usernameInput', (_label, input, expected) => {
    expect(firebaseSchema.parse(input)).toBe(expected);
  });

  it.each([
    ['period', 'a.b', '.'],
    ['hash', 'a#b', '#'],
    ['dollar', 'a$b', '$'],
    ['left bracket', 'a[b', '['],
    ['right bracket', 'a]b', ']'],
    ['slash', 'a/b', '/'],
    ['path traversal under a real user', 'pg/karma', '/'],
    ['leading @ before forbidden char', '@a.b', '.'],
    ['surrounding whitespace around forbidden char', ' a.b ', '.'],
    ['bare period', '.', '.'],
    ['bare hash', '#', '#'],
    ['leading @ then period', '@.', '.'],
  ])('rejects %s (%j), naming %j', (_label, input, char) => {
    expect(messagesFor(input, firebaseSchema)).toEqual([
      `contains "${char}" — HN usernames cannot contain ., #, $, [, ], /, or ASCII control characters; pass the account name from a by or author field.`,
    ]);
  });

  it('rejects every non-whitespace ASCII control character (U+0000–U+0008, U+000E–U+001F, U+007F) with U+XXXX', () => {
    for (const code of nonWhitespaceControlCodes) {
      const char = String.fromCharCode(code);
      const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
      const expected = [
        `contains ${hex} — HN usernames cannot contain ., #, $, [, ], /, or ASCII control characters; pass the account name from a by or author field.`,
      ];
      expect(messagesFor(`a${char}b`, firebaseSchema)).toEqual(expected);
      expect(messagesFor(char, firebaseSchema)).toEqual(expected);
      expect(messagesFor(`@${char}`, firebaseSchema)).toEqual(expected);
    }
  });

  it.each([
    ['a space', 'Paul Graham'],
    ['a tab', 'paul\tgraham'],
    ['a newline', 'paul\ngraham'],
    ['a vertical tab', 'paul\vgraham'],
    ['a form feed', 'paul\fgraham'],
    ['a carriage return', 'paul\rgraham'],
    ['a no-break space', 'paul\u{00A0}graham'],
    ['a space after the @', '@ pg'],
  ])('keeps the single whitespace message for %s without duplicate issues', (_label, input) => {
    expect(messagesFor(input, firebaseSchema)).toEqual([USERNAME_WHITESPACE_MESSAGE]);
  });

  it.each([
    ['an empty string', ''],
    ['whitespace alone', ' \t\n'],
    ['an @ alone', '@'],
    ['an @ inside whitespace', ' @ '],
  ])('keeps the single blank message for %s without duplicate issues', (_label, input) => {
    expect(messagesFor(input, firebaseSchema)).toEqual([
      'blank after trimming whitespace and a leading @ — pass an HN username.',
    ]);
  });

  it('advertises a string with minLength 1 and no pattern (default and io: input)', () => {
    for (const options of [undefined, { io: 'input' as const }]) {
      const { type, minLength, pattern } = z.toJSONSchema(firebaseSchema, options) as Record<
        string,
        unknown
      >;
      expect({ type, minLength, pattern }).toEqual({
        type: 'string',
        minLength: 1,
        pattern: undefined,
      });
    }
  });

  it.each([
    ['a long valid name', (chars: number) => 'a'.repeat(chars)],
    ['a long name ending in a forbidden character', (chars: number) => `${'a'.repeat(chars)}.`],
    ['a long name ending in a control character', (chars: number) => `${'a'.repeat(chars)}\u0001`],
    ['a long run of @', (chars: number) => '@'.repeat(chars)],
    ['breaks throughout', (chars: number) => 'a \r\n'.repeat(Math.ceil(chars / 4))],
  ])(
    'stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: (input) => void firebaseSchema.safeParse(input) });
    },
    120_000,
  );
});
