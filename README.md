<div align="center">
  <h1>@cyanheads/hn-mcp-server</h1>
  <p><b>Browse Hacker News feeds, threads, and user profiles with full-text search via MCP. STDIO or Streamable HTTP.</b>
  <div>4 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.4-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/hn-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/hn-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/hn-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun->=1.5.0-f9f1e1.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/hn-mcp-server/releases/latest/download/hn-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22hn-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fhn-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://hn.caseyjhand.com/mcp](https://hn.caseyjhand.com/mcp)

</div>

---

## Overview

Hacker News feeds, threads, and profiles. Browse ranked feeds, read full comment threads, look up users, and search stories, comments, polls, and jobs by keyword, author, date, or score.

### Tools

| Tool | Description |
|:---|:---|
| `hn_get_stories` | Fetch stories from an HN feed (top, new, best, ask, show, jobs), with title, URL, score, author, and comment count |
| `hn_get_thread` | Get an item and its comment tree as a threaded discussion, with depth and comment-count controls and a cursor to page through long threads |
| `hn_get_user` | Fetch a user profile with karma, about, and optionally a page of resolved submissions |
| `hn_search_content` | Search stories, comments, polls, and jobs via Algolia by keyword (optionally restricted to title, URL, or body text), by filters alone, or both — type, author, parent story, parent item (direct replies only), date range, minimum points, and minimum comment count |

### Agent skill

| Skill | Description |
|:---|:---|
| [`hn-guide`](skills/hn-guide/SKILL.md) | How to find a link's thread, search without Algolia's fuzzy matches, read large comment trees in full, and search what one user said. Served over MCP as `skill://hn-guide/SKILL.md` and shipped in the npm package |

## Capability reference

### `hn_get_stories` <sub>tool</sub>

- Six feed types: `top`, `new`, `best`, `ask`, `show`, `jobs`; `count` (default 30) and `offset` for pagination. One call serves at most 100 stories; any larger `count` is served at 100, and the `notice` says so and names the next `offset`
- Returns rank, id, type, title, url, domain, score, author, timestamp (`time` in Unix seconds plus `createdAt` in ISO 8601 UTC, rendered as `YYYY-MM-DDTHH:mm:ssZ (t:<unix>)` in `content[]`), comment count, and body text — each field but `rank`, `id`, and `type` omitted (not null) when HN doesn't provide it. `rank` is the story's 1-based position in the feed across pages, counted before omitted or failed items drop out, so a gap between consecutive ranks marks one
- Enrichment reports `total`, `offset`, and `hasMore`; while more stories remain, `truncated` is set and `notice` names the next `offset`, and a `notice` explains empty pages (empty feed, offset past end, or no live item on the page). On every page that drops deleted, dead, or missing items, the final one included, `notice` counts them by kind. The last page carries no truncation
- Items whose fetch failed after retries, or ran past the call's 50-second time budget, are listed in `failedIds` with a `notice` naming the retry, and the wait when a 429 failed any; a page where every item failed returns the classified error of its dominant cause instead of an empty list: `upstream_rate_limited` when any item was rate-limited, otherwise the most frequent declared upstream reason, or `upstream_no_response` (`Timeout`) when no answer from the HN API at all was the most common failure

---

### `hn_get_thread` <sub>tool</sub>

- `itemId` (also accepted as `id`) plus `depth` (default 3; 0 returns the item with no comments) and `maxComments` (default 25) capping one response across all levels; every comment is returned whole. One call resolves at most 10 levels and 200 comments; any larger `depth` is served at 10 and any larger `maxComments` at 200, and the `notice` says so and names the comment to pass as `itemId` or the `nextCursor` that reaches the rest
- Breadth-first traversal ranked like HN — top-ranked top-level comments resolve first, replies fill in only after the level above is exhausted
- Resumable: a response stopped by `maxComments`, an upstream rate limit, or the call's 50-second time budget returns `nextCursor`; passing it back as `cursor` with the same `itemId` continues at the next unseen comment. The cursor carries the unvisited comments themselves, so re-ranked replies cannot shift it, and the server keeps no session state. A cursor the tool did not issue, an altered one, or one passed with a different `itemId` fails with `invalid_cursor`
- The root carries its relationships and state: `parent`, `storyId` (the story or poll the discussion belongs to), and, when that story is found, `storyTitle` and `storyUrl` (absent for a text post) for a comment, `childCount` (its direct replies, dead and deleted included) at every `depth`, `poll` for a poll option, `parts` and resolved `options` (text and votes, at every depth) for a poll, and `deleted`/`dead` markers; both `item` and `comments[]` include optional `createdAt` (ISO 8601 UTC) beside Unix `time`, rendered as `YYYY-MM-DDTHH:mm:ssZ (t:<unix>)` in `content[]`. The `content[]` heading names the type — a title, `Comment by <author>`, `Poll option by <author> on poll <id>` — and marks a deleted or dead root
- Flat comment list carries `depth`/`parentId` for tree reconstruction, plus `childCount` and an `isOp` flag when the comment author submitted the thread's story — on a comment root, the story at `storyId`, never the comment's own author. Dead and deleted comments are left out, but their live replies are still returned at their true `depth`, with `parentId` naming the omitted comment
- `truncated` and `truncationReason` (`count`, `rate_limited`, `time`, or `depth` when replies lie below the depth limit, at `depth: 0` any reply of the root) are set only while comments remain unread — never on a terminal page, including a thread that loads in full at exactly the cap. `notice` reports deleted, dead, and missing comments omitted during traversal, missing poll options, and a story that did not load, and the next step: the cursor, or a larger `depth` or a comment id as `itemId`, naming by ID any omitted comment whose replies the depth limit cut
- Comments and poll options whose fetch failed after retries or ran past the call's time budget are listed in `failedIds`, and `notice` names them with the retry, and the wait when a 429 failed a poll option; failed comments ride in `nextCursor`, so paging on retries them rather than skipping them. The root item is still returned, and a failure is never passed off as a `maxComments`/`depth` limit

---

### `hn_get_user` <sub>tool</sub>

- `username` is case-sensitive, trimmed, and loses one leading `@` (`@pg` looks up `pg`); a name that still holds whitespace is rejected as a display name, and one containing Firebase-forbidden path characters (`.`, `#`, `$`, `[`, `]`, `/`, or ASCII control characters) is rejected before any upstream call; `includeSubmissions` (default false) resolves recent submissions, with `submissionCount` (default 10) and `submissionOffset` paging through a long history. One call resolves at most 50 submissions; any larger `submissionCount` is served at 50, and the `notice` says so and names the next `submissionOffset`
- Profile includes karma, creation time (`created` in Unix seconds plus required `createdAt` in ISO 8601 UTC), and about text (HTML stripped, italics as `*…*`); submissions include optional `createdAt` beside Unix `time` (both rendered as `YYYY-MM-DDTHH:mm:ssZ (t:<unix>)` in `content[]`), filter out dead/deleted items, and `notice` counts what a window drops, by kind
- Every submission carries `childCount` (its direct replies from HN's `kids`, dead and deleted included, poll `parts` excluded; rendered as `<n> replies` after `<n> comments` when present and before the date). A comment submission also carries its `parent` and a poll-option submission its `poll`, so either links back to what it answered
- Enrichment echoes `submissionOffset` and the offset to send next, or a notice when the requested offset is past the end of the history
- Submissions whose fetch failed after retries, or that the call's 50-second time budget cut, are listed in `failedIds` with a `notice` naming the retry (and the budget, when it cut them, and the wait when a 429 failed any); a window where every submission failed returns the classified error of its dominant cause, as `hn_get_stories` does, with `upstream_no_response` (`Timeout`) when no answer was the most common failure, the budget cutting them all included
- A final window that drops dead, deleted, or absent submissions gets a `notice` counting them by kind, with no next-offset hint; one with none live also gets the `submissionOffset` and `total`

---

### `hn_search_content` <sub>tool</sub>

- Free-text `query` — typo-tolerant, with the last term also matching as a prefix except when the prepared query ends in a single unquoted positive ASCII letter (such as `C`, `Plan B`, `AT&T`, or `USB-C`), which sends `queryType=prefixNone` while keeping typo tolerance on; wrap a term in double quotes to match it exactly and put `-` before one to exclude it (a `-` before a phrase or host, as in `-"release notes"` or `-ziglang.org`, makes the search match nothing, so put `-` before each of its words instead); Algolia splits unquoted `&` and `/` compounds with a single-character side (such as `AT&T`, `I/O`, or `24/7`) into separate words, so `notice` suggests quoting them (e.g. `"AT&T"`) to match those words as a phrase without auto-quoting; Algolia has no Boolean operators, so standalone uppercase `OR`, `AND`, and `NOT` outside quotes are sent unchanged as required words and `notice` explains what to send instead (separate searches for `OR`, omit `AND`, `-word` for `NOT`); paired typographic double quotes (`“zig”`, `«zig»`) are sent as `"` unless they sit inside or cross a phrase in straight quotes (`"27” monitor"` and `“rust "async" runtime”` stay as typed so the inner straight-quoted phrase keeps exact matching, while clean typographic pairs after a crossed one still map to `"`), and a `-` glued to punctuation (`v=-abc`) is dropped, with the `notice` naming each hyphen dropped, any single-letter prefix exception, `&`/`/` compound phrase-quote advice, uppercase Boolean operators searched as required words, and every exclusion Algolia reports; at most 512 UTF-8 bytes once rewritten, else `query_too_long` — with optional `searchIn` (`["title" | "url" | "text"]`) to restrict keyword matching to specific fields, plus `tags` (`story`/`comment`/`poll`/`job`/`ask_hn`/`show_hn`/`launch_hn`/`front_page`), `author` (the exact, case-sensitive username; trimmed, with one leading `@` dropped, and a name that still holds whitespace is rejected as a display name, and one with a comma or closing parenthesis because Algolia reads either as filter syntax), `storyId`, `parentId`, `dateRange`, `minPoints`, and `minComments` filters; `sort` by relevance or date; `count` (default 10; a value above 1,000, the most hits Algolia serves per search, is served at 1,000 — `count: 1000` on `page: 0` returns the entire reachable result set in one call; pair large counts with `view: "compact"` or `view: "excerpt"` to keep payloads small) and `page` for pagination
- `searchIn` requires a `query` (filter-only calls with `searchIn` fail with `search_in_requires_query`) and composes with the URL rewrites; pair `searchIn: ["url"]` with `tags: "story"` to find submissions from a domain without matching stories that merely link it in their body. Comments match only `"text"` (Algolia does not search `story_title` or `story_url`) and jobs match only `"title"` or `"url"`
- `tags: "front_page"` is the front page right now (about 30 stories), never past front pages; for an earlier window, use `tags: "story"` with `dateRange` and `minPoints`
- `query` is optional when a filter is set — list Ask HN, Show HN, Launch HN, polls, or jobs on their own, or pass a story's `storyId` with `tags: "comment"` to search within one thread, or a `parentId` to search the direct replies to one story, poll, or comment (the postings in a "Who is hiring?" thread). No query and no filter fails with `missing_query_or_filter`, and a `query` with no searchable term, such as `!!!`, fails with `query_without_terms`
- To check whether a page was discussed, pass its URL alone as `query` — starting with `http://`, `https://`, or `www.` with characters after it, or a bare host and path such as `en.wikipedia.org/wiki/Zig` (bare prefixes like `https://` or `www.`, bare domains without `/`, quoted URLs, and URLs with other words are not URLs alone and keep default matching): the leading `http://`, `https://`, or `www.` is dropped before searching, so submissions under either scheme, with or without `www.`, all match; its quote marks stay as typed; and the search runs with typo tolerance and prefix matching off (`typoTolerance=false`, `queryType=prefixNone` on both relevance and date sort) so near-miss digits or longer words do not match. URLs are still matched by their tokenized words rather than phrase-quoted, so another page holding all of those words can still appear. On an empty first page, `notice` suggests retrying any URL alone without `#fragments` or tracking parameters; when its path holds non-ASCII characters or parentheses, `notice` also offers the URL's other spelling to search too, since Algolia matches the two spellings separately: their escapes decoded, or else its non-ASCII characters percent-encoded with its parentheses left raw, the spelling a browser copies, or its parentheses encoded when it holds no non-ASCII character. No other spelling is offered when it would be too long to search. The output `query` and the notice show what was searched
- `parentId` matches one level: the top-level comments of a story or poll, or the replies to one comment, never replies to replies, which `storyId` with `tags: "comment"` reaches. It applies to comments only, so combining it with `tags` other than `"comment"`, `minPoints`, or `minComments` fails with `parent_id_comments_only`, and `searchIn` restricted to `"title"` or `"url"` matches nothing. `totalHits` counts live replies, so it can read below the `childCount` `hn_get_thread` reports
- `dateRange` bounds take ISO 8601 (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or a date-time with optional offset), read as UTC and both exclusive; an empty or out-of-order range fails with `invalid_date_range`
- `minPoints` applies to stories and polls — comments and jobs carry no points, so pairing it with `tags: "comment"` or `"job"` fails with `min_points_unscored_type`, and pairing it with `parentId` fails with `parent_id_comments_only`, whatever `tags` holds
- `minComments` applies to stories and polls the same way: any value, 0 included, excludes comments, jobs, and poll options, so an untagged search returns only stories and polls, and pairing it with `tags: "comment"` or `"job"` fails with `min_comments_unscored_type`, and with `parentId` fails with `parent_id_comments_only`, whatever `tags` holds. It filters; it does not sort
- A comment hit (`type: "comment"`) carries `parentId` (its story's id for a top-level comment, otherwise the parent comment's id, which `hn_get_thread` reads), `childCount` (its direct reply count as of `indexUpdatedAt`, dead and deleted included, `0` when none; present in `full`, `compact`, and `excerpt`, omitted on stories, polls, jobs, poll options, and untyped hits), and, when its story links out, `storyUrl`; in `content[]` the meta line shows `parent:<id>` and `<n> replies` before the date, and the story link sits on its own line
- `view: "compact"` drops the two body-text fields (`text`, `highlights.text`), which otherwise repeat a long comment twice per hit — pass a hit id to `hn_get_thread` to read the body. `view: "excerpt"` (enabled by default; disable with `HN_EXCERPT_VIEW=false`) keeps those same compact fields and adds `excerpt`: up to 25 whole words extracted locally from the HTML-stripped body around the first aligned body match (or from the start when unhighlighted, unalignable, or on a job), with `…` only where words were omitted, rendered in `content[]` with a pointer to `hn_get_thread` (`itemId <id>`). Omitted when a hit has no body, and always absent under `full` and `compact`. In `full`, every hit carries its whole body
- Each hit carries `indexUpdatedAt` when the index has one: when Algolia last wrote the record, not when the item changed, so an old value does not mean `points` or `numComments` are out of date
- Each hit carries its `type` (`story`, `comment`, `poll`, `pollopt`, `job`) when Algolia records one. Untagged searches also return poll options, which carry only an id, author, vote count, and dates — `hn_get_thread` reads an option's text and poll. A poll hit has no `storyId`; its own `id` is the discussion root. `title`, `author`, and `createdAt` are omitted when the index has none, as on an item HN left bare
- Job descriptions come back as `text`, though keywords don't search them. A poll's own text is not in the search index, so a poll hit never carries `text`; `hn_get_thread` reads it
- Highlight metadata (`highlights.title`, `highlights.text`, `matchedWords`) shows which terms matched and where; `highlights.text` is the matched body in full with `<em>` markers, absent when Algolia returned no body highlight, which does not mean the body lacks the terms; on a hit Algolia left unhighlighted, `highlights` and `matchedWords` are absent and `text` still holds the body
- Enrichment echoes the applied `criteria` — each filter set (`searchIn` deduplicated in order, `author` as searched, trimmed with one leading `@` dropped, `dateRange` as the exclusive UTC bounds applied, to the second), plus `sort`, `count`, and `view` with defaults filled — so a saved result says what it answers
- Enrichment reports `totalHits`, `page`, and the actual reachable `totalPages` — not derived from `totalHits`, since broad queries report far more hits than Algolia will serve. `totalHitsExact: false` marks `totalHits` as an estimate, and `reachableHits: 1000` marks a search that matches more than Algolia's 1,000-hit ceiling; the last page of such a search gets a notice naming the ceiling and narrower `dateRange` windows to reach the rest. While more pages remain, `truncated` is set and `notice` names the next `page`; a page past the end gets a notice naming the last valid page (or `page: 0` past the ceiling). Each page a notice names comes with the `count` it is counted in unless that is the default, so the call works as written

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

HN-specific:

- Two upstream APIs: HN's Firebase API for feeds, items, and users; Algolia's HN Search API for full-text search
- Concurrent batch fetching with configurable parallelism for item resolution (`HN_CONCURRENCY_LIMIT`)
- HTML bodies stripped to plain text — entities decoded once, code blocks kept verbatim, each link rendered once as its full URL, italics kept as `*…*` — while titles, which are not HTML though some carry entities, are entity-decoded and never tag-stripped
- Server-level `instructions` forwarded to LLM clients on `initialize` — item types, ID reuse across tools, case-sensitive usernames, field sparsity, how Markdown encoding in `content[]` reads
- No API keys required — both upstream APIs are public; every request identifies itself with a `User-Agent` of `hn-mcp-server/<version>` and the repository URL

Agent-friendly output:

- Graceful partial failure — an item whose fetch fails after retries is reported by ID in `failedIds`, apart from deleted, dead, or nonexistent items, rather than silently shrinking the result; each `hn_get_thread`, `hn_get_stories`, and `hn_get_user` call runs under one 50-second time budget, so hung fetches cannot hold it past an MCP client's 60-second timeout; the same three tools count the deleted, dead, and missing items they drop in `notice`; a rate-limited item stops the batch instead of sending every remaining item through its own retry ladder
- Discriminated output contracts — typed error reasons (`item_not_found`, `upstream_rate_limited`, `upstream_html`, …) with per-reason recovery text (a rate limit passes on the upstream's `Retry-After` as `retryAfter`), and a `depth`/`parentId` pair on every comment so callers reconstruct the tree without guessing nesting
- Pagination provenance — every paged listing echoes the offset it used (`offset`, `submissionOffset`, `page`) plus the exact next-offset value in `notice`, `hn_search_content` also echoes the `criteria` it searched with, and `hn_get_thread` returns a self-contained `nextCursor`, so an agent can resume without recomputing state
- Response shaping — HTML stripping, URL normalization, and domain extraction remove upstream markup noise; `hn_search_content`'s `view: "compact"` drops the two body-text fields that otherwise duplicate a hit's full text, and `view: "excerpt"` returns a local 25-word context snippet around the first body match with an `hn_get_thread` pointer
- Encoded upstream text — in `content[]`, bodies are quoted code fences and single-line values (titles, usernames, domains, matched terms) are fully escaped, so Markdown and HTML typed into either one show as text in a render and a comment cannot pass for a server-authored line

## Getting started

### Public Hosted Instance

A public instance is available at `https://hn.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "hn-mcp-server": {
      "type": "streamable-http",
      "url": "https://hn.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add to your MCP client configuration file:

```json
{
  "mcpServers": {
    "hn-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/hn-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "hn-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/hn-mcp-server"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "hn-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "MCP_TRANSPORT_TYPE=stdio",
        "ghcr.io/cyanheads/hn-mcp-server:latest"
      ]
    }
  }
}
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js >= 24)

### Installation

```sh
git clone https://github.com/cyanheads/hn-mcp-server.git
cd hn-mcp-server
bun install
```

## Configuration

All configuration is via environment variables. No API keys required — HN APIs are public.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `HN_CONCURRENCY_LIMIT` | Max concurrent HTTP requests for batch item fetches (integer, 1–50). | `10` |
| `HN_CLAMP_LIMITS` | Serve a `count`, `submissionCount`, `maxComments`, or `depth` above its per-call cap at the cap. `false` rejects it and advertises the cap as the input's maximum. | `true` |
| `HN_EXCERPT_VIEW` | Advertise and accept `view: "excerpt"` on `hn_search_content`. `false` disables `"excerpt"`, advertising and accepting only `"full"` and `"compact"` and omitting `"excerpt"` from advertised `input.view`/`criteria.view` schemas and errors. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_HOST` | HTTP server host. | `127.0.0.1` |
| `MCP_SESSION_MODE` | HTTP session handling: `stateful`, `stateless`, or `auto` (resolves to `stateful`). The server declares `stateless` in source, and the published Docker image and `.env.example` set it too; a meaningful env value still overrides. | `stateless` |
| `MCP_LOG_LEVEL` | Log level: `debug`, `info`, `notice`, `warning`, `error`. | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Dev mode (auto-reload):**

  ```sh
  MCP_TRANSPORT_TYPE=stdio bun --watch src/index.ts   # stdio
  MCP_TRANSPORT_TYPE=http bun --watch src/index.ts    # HTTP
  ```

- **Build and run:**

  ```sh
  bun run rebuild
  bun run start:stdio   # or start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  ```

### Docker

```sh
docker build -t hn-mcp-server .
docker run --rm -p 3010:3010 hn-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/hn-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and inits the HN service. |
| `src/config/` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/services/hn/` | HN Firebase + Algolia API client and domain types. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging
- All tools are read-only — no auth scopes required
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
