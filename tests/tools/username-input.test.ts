/**
 * @fileoverview Tests for the HN account-name input schema `hn_get_user` and `hn_search_content` share.
 * @module tests/tools/username-input.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  firebaseUsernameInput,
  searchAuthorInput,
  USERNAME_WHITESPACE_MESSAGE,
  usernameInput,
} from '@/mcp-server/tools/username-input.js';
import { expectLinearCpu } from '../helpers/cpu-time.js';

const schema = usernameInput('pass an HN username.');
const firebaseSchema = firebaseUsernameInput('pass an HN username.');
const authorSchema = searchAuthorInput('pass an HN username.');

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

  it('leaves a comma and a closing parenthesis to the profile lookup', () => {
    for (const input of ['pg,story', 'pg)']) {
      expect(firebaseSchema.parse(input)).toBe(input);
    }
  });
});

describe('searchAuthorInput', () => {
  const COMMA =
    'contains "," — author takes one account name, from a by or author field. Make one call per account, and use tags to filter by type.';
  const PARENTHESIS = 'contains ")" — author takes one account name, from a by or author field.';

  it.each([
    ['a bare name', 'pg', 'pg'],
    ['a handle inside whitespace', ' @pg ', 'pg'],
    ['mixed case', 'Animats', 'Animats'],
    ['dashes and underscores', 'a-b_c', 'a-b_c'],
    ['only the first of two leading @', '@@pg', '@pg'],
  ])('reads %s identically to usernameInput', (_label, input, expected) => {
    expect(authorSchema.parse(input)).toBe(expected);
  });

  it('accepts every other ASCII character that is not whitespace', () => {
    for (let code = 0; code < 0x80; code++) {
      const char = String.fromCharCode(code);
      if (/\s/.test(char) || char === ',' || char === ')') continue;
      for (const input of [`p${char}g`, `pg${char}`]) {
        expect(authorSchema.parse(input), `U+${code.toString(16)}`).toBe(input);
      }
    }
  });

  it.each(['，', '）', '﹐', '﹚', '、', '،', '⁾', '₎', '❩', '​', '́'])(
    'accepts the look-alike %j, which the index matches to no one',
    (char) => {
      expect(authorSchema.parse(`pg${char}story`)).toBe(`pg${char}story`);
      expect(authorSchema.parse(`pg${char}`)).toBe(`pg${char}`);
    },
  );

  it.each([
    ['a comma between two values', 'pg,story', [COMMA]],
    ['a trailing comma', 'pg,', [COMMA]],
    ['a comma alone', ',', [COMMA]],
    ['several commas, named once', 'a,b,c', [COMMA]],
    ['a comma after the @ strip', '@pg,story', [COMMA]],
    ['a trailing parenthesis', 'pg)', [PARENTHESIS]],
    ['a parenthesis alone', ')', [PARENTHESIS]],
    ['both characters', 'a,b)', [COMMA, PARENTHESIS]],
    ['a comma and a space', 'pg, dang', [USERNAME_WHITESPACE_MESSAGE, COMMA]],
    ['a parenthesis and a space', 'Paul (pg)', [USERNAME_WHITESPACE_MESSAGE, PARENTHESIS]],
  ])('rejects %s (%j)', (_label, input, messages) => {
    expect(messagesFor(input, authorSchema)).toEqual(messages);
  });

  it('keeps the single whitespace and blank messages of usernameInput', () => {
    expect(messagesFor('Paul Graham', authorSchema)).toEqual([USERNAME_WHITESPACE_MESSAGE]);
    expect(messagesFor(' @ ', authorSchema)).toEqual([
      'blank after trimming whitespace and a leading @ — pass an HN username.',
    ]);
  });

  it('advertises exactly a string with minLength 1 (default and io: input)', () => {
    for (const options of [undefined, { io: 'input' as const }]) {
      const { $schema: _dialect, ...advertised } = z.toJSONSchema(authorSchema, options);
      expect(advertised).toStrictEqual({ type: 'string', minLength: 1 });
    }
  });

  it.each([
    ['a long valid name', (chars: number) => 'a'.repeat(chars)],
    ['a long run of commas', (chars: number) => ','.repeat(chars)],
    ['a long name ending in a parenthesis', (chars: number) => `${'a'.repeat(chars)})`],
    ['breaks throughout', (chars: number) => 'a \r\n'.repeat(Math.ceil(chars / 4))],
  ])(
    'stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: (input) => void authorSchema.safeParse(input) });
    },
    120_000,
  );
});
