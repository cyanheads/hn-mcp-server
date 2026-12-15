/**
 * @fileoverview Input schemas for an HN account name. `hn_get_user`'s `username`
 * and `hn_search_content`'s `author` share the base normalization: trimmed,
 * one leading `@` dropped, then refused when blank or still holding whitespace.
 * `hn_get_user` layers a check for Firebase Realtime Database forbidden path
 * characters (`.`, `#`, `$`, `[`, `]`, `/`, and non-whitespace ASCII control
 * characters) because its lookup hits Firebase `/user/<name>.json`.
 * `hn_search_content` sends the name inside an Algolia tag filter, which answers
 * those characters with zero hits; it layers a check for the two characters that
 * filter reads as syntax instead, `,` and `)`.
 * @module mcp-server/tools/username-input
 */

import { z } from '@cyanheads/mcp-ts-core';

/** The rejection for a name that holds whitespace after the trim and the `@` strip — a display name, not an account name. */
export const USERNAME_WHITESPACE_MESSAGE =
  'contains whitespace — HN usernames have none; pass the account name from a by or author field, not a display name.';

/**
 * First character in `name` that Firebase Realtime Database rejects in a key
 * (`.`, `#`, `$`, `[`, `]`, `/`, or non-whitespace ASCII control characters
 * `U+0000`–`U+0008`, `U+000E`–`U+001F`, `U+007F`), or `undefined` when none
 * appears. `U+0009`–`U+000D` are excluded because `.trim()` strips them at the
 * edges and `USERNAME_WHITESPACE_MESSAGE` rejects them inside a name.
 */
function findFirebaseForbiddenChar(name: string): string | undefined {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (
      code === 0x2e || // .
      code === 0x23 || // #
      code === 0x24 || // $
      code === 0x5b || // [
      code === 0x5d || // ]
      code === 0x2f || // /
      code <= 0x08 ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return name[i];
    }
  }
  return undefined;
}

/** Format the rejection message for a Firebase-forbidden character (`U+XXXX` for control characters). */
function formatFirebaseForbiddenMessage(char: string): string {
  const code = char.charCodeAt(0);
  const label =
    code <= 0x1f || code === 0x7f
      ? `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
      : `"${char}"`;
  return `contains ${label} — HN usernames cannot contain ., #, $, [, ], /, or ASCII control characters; pass the account name from a by or author field.`;
}

/**
 * An HN account name as a caller writes it. The parsed value is the name to
 * look up: `@pg` and ` pg ` both read as `pg`. Only the first `@` is dropped,
 * since `@@pg` has no single reading.
 *
 * `blankRecovery` completes the blank message with what the field's caller
 * should do instead. The strip and the whitespace check run in the handler's
 * parse and are absent from the advertised JSON Schema, which stays
 * `{ type: 'string', minLength: 1 }`: a client validating against a pattern
 * would see the raw value and refuse the padded and `@` forms accepted here.
 */
export function usernameInput(blankRecovery: string) {
  return z
    .string()
    .trim()
    .overwrite((name) => name.replace(/^@/, ''))
    .min(1, `blank after trimming whitespace and a leading @ — ${blankRecovery}`)
    .refine((name) => !/\s/.test(name), USERNAME_WHITESPACE_MESSAGE);
}

/**
 * {@link usernameInput} extended with Firebase Realtime Database key validation
 * for `hn_get_user`. Rejects `.`, `#`, `$`, `[`, `]`, `/`, and non-whitespace
 * ASCII control characters before any upstream request, while keeping the
 * advertised JSON Schema at `{ type: 'string', minLength: 1 }` with no `pattern`.
 */
export function firebaseUsernameInput(blankRecovery: string) {
  return usernameInput(blankRecovery).superRefine((name, ctx) => {
    const forbidden = findFirebaseForbiddenChar(name);
    if (forbidden !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: formatFirebaseForbiddenMessage(forbidden),
      });
    }
  });
}

/**
 * {@link usernameInput} extended with Algolia tag-filter validation for
 * `hn_search_content`'s `author`, which is sent as `author_<name>` in a
 * comma-separated tag list. Algolia reads a `,` in the name as the next filter
 * (`pg,story` searches pg's stories, `pg,-story` everything else by pg) and
 * ignores a trailing `)`, so either can answer for an account other than the
 * one named. Any other character a username cannot hold matches nothing, so it
 * goes through. The advertised JSON Schema stays `{ type: 'string', minLength: 1 }`.
 */
export function searchAuthorInput(blankRecovery: string) {
  return usernameInput(blankRecovery)
    .refine(
      (name) => !name.includes(','),
      'contains "," — author takes one account name, from a by or author field. Make one call per account, and use tags to filter by type.',
    )
    .refine(
      (name) => !name.includes(')'),
      'contains ")" — author takes one account name, from a by or author field.',
    );
}
