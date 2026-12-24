# hn-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `hn_get_stories` | Fetch stories from an HN feed (top, new, best, ask, show, jobs). Returns enriched story objects with title, URL, score, author, and comment count. | `feed` (enum), `count`, `offset` | `readOnlyHint` |
| `hn_get_thread` | Get an item and its comment tree as a threaded discussion. Resolves child comments by ranked breadth-first traversal, resumable through a cursor. With depth 0, returns just the item — doubles as an item lookup. | `itemId`, `depth`, `maxComments`, `cursor` | `readOnlyHint` |
| `hn_get_user` | Get an HN user profile with karma, about, and optionally one page of their submissions resolved into full items. | `username`, `includeSubmissions`, `submissionCount`, `submissionOffset` | `readOnlyHint` |
| `hn_search_content` | Search Hacker News stories, comments, polls, and jobs via Algolia — by keyword (optionally restricted to title, URL, or body text), by filters alone, or both. Supports filtering by content type, author, parent story, parent item (direct replies only), date range, minimum points, and minimum comment count. | `query`, `searchIn`, `tags`, `author`, `storyId`, `parentId`, `sort`, `dateRange`, `minPoints`, `minComments`, `count`, `page`, `view` | `readOnlyHint` |

### Resources

None. Item and user lookups are handled by `hn_get_thread` (depth 0) and `hn_get_user` respectively — both add value over raw API responses by resolving nested IDs.

### Prompts

None. Data-oriented server with no recurring interaction patterns that benefit from structured prompt templates.

---

## Overview

MCP server wrapping the [Hacker News API](https://github.com/HackerNews/API) (Firebase) and [HN Search API](https://hn.algolia.com/api) (Algolia). Gives LLM agents the ability to browse HN feeds, read threaded discussions, search for topics, and look up users and items — all read-only.

The server's primary value-add over raw API calls:

1. **Batch resolution** — feeds return ID arrays; the server fetches and enriches them into complete story objects in one tool call
2. **Thread traversal** — comment trees require recursive `kids` resolution; the server walks the tree and returns a structured, readable discussion
3. **User enrichment** — user profiles include submission IDs only; the server optionally resolves a page of submissions into full items
4. **Unified search** — wraps Algolia's HN search with a clean interface for finding discussions by topic

## Requirements

- Read-only access to all public HN data (stories, comments, jobs, polls, users, feeds)
- Full-text search across stories and comments via Algolia
- Threaded comment tree resolution with configurable depth and comment-count limits
- Concurrent batch fetching with configurable concurrency limits
- No authentication required (both APIs are public)
- The HN Firebase API documents no rate limit; HN Search (Algolia) limits each IP to 10,000 requests per hour. Neither documents a 429 status or a `Retry-After` header; Algolia returns HTTP 403 on burst traffic instead of 429

---

## Conventions used below

Every tool splits its response across three surfaces:

- **Output** — the tool's `output` schema, returned as `structuredContent` and rendered into `content[]` by `format()`.
- **Enrichment** — the `enrichment` block: pagination totals, truncation flags, and agent-facing notices. Reaches both surfaces, keyed separately from the data.
- **Errors** — the `errors[]` contract: the `reason` values a caller can switch on, each with a recovery hint.

Fields marked optional are absent (not null) when HN omits them — the APIs populate fields sparsely.

---

## Tool Details

### `hn_get_stories`

Browse curated HN feeds. Fetches the feed's ID array, slices by offset/count, then batch-fetches each item in parallel.

**Input**

| Field | Type | Default | Notes |
|:------|:-----|:--------|:------|
| `feed` | enum `top \| new \| best \| ask \| show \| jobs` | — | Required. `top` includes jobs. |
| `count` | integer ≥ 1 | `30` | At most 100 stories are served per call; a larger value is served at 100 (see Per-call Caps). Larger counts take longer — each item is a separate fetch. Unadvertised `inputAliases`: `limit` → `count` (`inputSchema` unchanged; passing both fails `invalid_arguments` with `limit is an alias of count; send one of them, not both.`). |
| `offset` | integer ≥ 0 | `0` | Items to skip from the start of the feed. |

**Output**

| Field | Type | Notes |
|:------|:-----|:------|
| `stories[].rank` | number | The story's 1-based position in the feed's ID list when fetched: `offset` plus its slot on the page, plus 1, counted before omitted or failed items drop out, so a gap between consecutive ranks marks one. An output field rather than enrichment because `format()` receives only the output. |
| `stories[].id` | number | Item ID — chains to `hn_get_thread`. |
| `stories[].type` | string | `story` or `job`. |
| `stories[].title` | string? | |
| `stories[].url` | string? | Absent for Ask HN / text posts. |
| `stories[].domain` | string? | Bare hostname from `url`, leading `www.` stripped. |
| `stories[].score` | number? | |
| `stories[].by` | string? | |
| `stories[].time` | number? | Unix seconds. |
| `stories[].descendants` | number? | HN's count of live comments in the thread (`descendants`); dead and deleted comments are not counted. Absent for jobs. |
| `stories[].text` | string? | Body text for Ask HN / text posts, HTML stripped; italics come back as `*…*` (see HTML Handling). |
| `feed` | string | Which feed was fetched. |

**Enrichment**: `total`, `offset`, `hasMore`, plus `truncated` / `shown` / `cap` only while more stories remain (`hasMore`), with a `notice` naming the next `offset` and, below the 100 cap, suggesting a larger `count`; `cap` is the `count` served. The last page carries none of them. A `count` above 100 adds its served-at-100 sentence to the `notice` on every page, the last included. An empty page gets a `notice` saying why (empty feed, offset past the end, or no live item on the page). Items dropped as deleted, dead, or missing are counted by kind in the `notice` on every page that drops any, the last included (see Dead and Deleted Items). Items whose fetch failed after retries or ran past the call's 50-second time budget are listed in `failedIds`, and the `notice` names them with the retry (same `offset`, or the ID to `hn_get_thread`) and, when the budget cut any, says so, and names the wait when a 429 failed any; a page where every item failed throws its dominant cause instead (see `settlePage` under Batch Fetching). The feed fetch and the item batch share one 50-second budget from the call's start; no item fetch starts past it.

**Errors**: `upstream_rejected`, `upstream_rate_limited`, `upstream_unavailable`, `upstream_html`, `upstream_malformed`, `upstream_no_response` (every item on the page failed, none with a 429, and no answer from the HN API was the most common failure), `retry_deadline_exceeded` (the feed fetch's retries ran past the call's 50-second budget).

### `hn_get_thread`

The highest-value tool. Fetches an item and resolves its comment tree, handling traversal that would otherwise require dozens of sequential item fetches. Returns a flat comment list ordered by ranked BFS — at each level, comments appear in HN's ranked order before descending to the next depth. On wide threads (many direct replies), this favors breadth over depth; callers page on with `nextCursor`, raise `depth`, or call again with a specific comment's `itemId` to drill into a subtree.

**Input**

| Field | Type | Default | Notes |
|:------|:-----|:--------|:------|
| `itemId` | integer | — | Required. Story, comment, job, poll, or poll option. Unadvertised `inputAliases`: `id` → `itemId` (`inputSchema` unchanged; passing both fails `invalid_arguments` with recovery hint `id is an alias of itemId; send one of them, not both.`). |
| `depth` | integer ≥ 0 | `3` | `0` = item only, no comments. At most 10 levels are served per call; a larger value is served at 10 (see Per-call Caps). Ignored with `cursor`, which carries the depth it was issued with. |
| `maxComments` | integer ≥ 1 | `25` | Comments in one response, across all depth levels. At most 200 are served per call; a larger value is served at 200 (see Per-call Caps). |
| `cursor` | string? | — | `nextCursor` from a previous call with the same `itemId`. Omit (or send empty) to start from the top. |

**Output**

| Field | Type | Notes |
|:------|:-----|:------|
| `item` | object | `id`, `type`, `childCount`, and optional `by`, `time`, `title`, `url`, `text` (HTML stripped, italics as `*…*`), `score`, `descendants`; `parent` (comment roots), `poll` (poll-option roots), `parts` (poll roots), and `deleted: true` / `dead: true` only when HN sets them. |
| `item.childCount` | number | The root's direct replies, counted from its `kids` at every `depth` including `0`, as `comments[].childCount` counts a comment's: dead and deleted replies included, poll options (`parts`) not. `0` for a root without `kids`. |
| `item.storyId` | number? | Comment roots only, at every `depth` including `0`: the story or poll the discussion belongs to (see OP on a comment root). Absent when it could not be found. |
| `item.storyTitle` | string? | Comment roots only: the title of the story or poll at `item.storyId`, entity-decoded. Absent when the story was not found, has no title (a deleted one), or on a continuation page could not be loaded or has no record at HN; the `notice` says which. |
| `item.storyUrl` | string? | Comment roots only: the external link URL of that story, normalized. Absent for a text post, and when the story was not found, was deleted, or on a continuation page could not be loaded or has no record at HN; the `notice` says which. |
| `item.options[]` | array? | Poll roots only, at every `depth` including `0`: `{ id, text?, score?, deleted?, dead? }` in `parts` order. Deleted and dead options are kept and marked; a failed option fetch goes to `failedIds`, and an option HN has no record of is counted in the `notice`. Not counted in `maxComments` or `totalLoaded`. |
| `comments[].id` | number | |
| `comments[].by` | string? | |
| `comments[].time` | number? | |
| `comments[].text` | string? | HTML stripped; italics come back as `*…*` (see HTML Handling). |
| `comments[].depth` | number | `0` = direct reply to root. |
| `comments[].parentId` | number | The root or a comment — possibly a dead or deleted one omitted from the list (see Dead and Deleted Items). |
| `comments[].childCount` | number | Direct children — may exceed what was resolved. |
| `comments[].isOp` | `true`? | Present only when the comment author submitted the thread's story or poll — the root itself, or for a comment root the story at `item.storyId`. Absent when either author is unknown; a `notice` says so when the story was not found or has no author. |

**Enrichment**: `totalLoaded` (this page), `totalAvailable` (HN's `descendants`, a count of live comments only — comment and job roots omit it), and, only while comments remain unread, `truncated` with `truncationReason`:

| Reason | Stopped by | Continue with |
|:-------|:-----------|:--------------|
| `count` | `maxComments`, or the 1,000-item ceiling one call examines | `nextCursor` |
| `rate_limited` | an upstream 429 — nothing more is fetched that call | `nextCursor`, after the wait the notice names |
| `time` | the call's 50-second time budget: no batch is sent with under one request timeout (10 s) left, and a batch the budget cut (the last one included) stops the walk | `nextCursor` |
| `depth` | replies below the depth limit; at `depth: 0`, any `kids` of the root, with no `nextCursor` | a larger `depth` (the only lever at `depth: 0`), or as `itemId` a comment at the last level that shows replies, or an omitted one the `notice` names |

A cursor reason wins over a depth cut on the same page; the depth cut is carried in the cursor and reported on the page where the cursor runs out. Its lever names only the drill-in targets that page can vouch for: a comment it returns at the last level with replies, the dead or deleted comments it met there with replies (by ID), and, for a cut carried from an earlier page, a comment that page showed with replies or named as omitted. A page `nextCursor` continues names the omitted ones it met in a sentence of its own, since the cut it carries forward is a single flag. On a page a cursor continued, the depth lever reads "depth (max 10) without cursor", since a cursor keeps the depth it was issued with. `shown` / `cap` accompany `count`, with `cap` the `maxComments` served. A terminal page — nothing left to fetch, nothing below the depth limit — carries no `truncated`, reason, cursor, or cut notice, including a thread that loads in full at exactly `maxComments`. `failedIds` lists comments and poll options whose fetch failed after retries or ran past the call's 50-second time budget, and `notice` carries, in order: the story-lookup sentences for a comment root, the deleted, dead, and missing comment counts, the missing poll options, the failed comment IDs and the failed poll-option IDs with the retry (a 429 on an option fetch adds the wait), then the next step for the reason above, and the sentence for a `maxComments` or `depth` served at its cap (see Per-call Caps). A failure is never blamed on the limits, and the root is returned even when every comment failed.

**Errors**: `item_not_found`, `invalid_cursor` (a cursor that decodes to no state this tool issued — an altered payload, or one longer than any it issues — or one passed with a different `itemId` than it was issued for; logged at `notice`), `retry_deadline_exceeded` (the root fetch's retries ran past the call's 50-second budget), plus the five upstream reasons.

#### Resumable traversal

The cursor is a base64url binary payload carrying `itemId`, `depth`, the running comment count, the depth-cut flag, the unvisited frontier as `(id, parentId)` pairs grouped by level and parent, and the story a comment root resolved to (`0` when none). Each call re-fetches the root, re-seeds the BFS from the frontier, and walks it in chunks no larger than the comments still wanted, so a dead, deleted, missing, or failed item never pushes a later sibling out of the page. A page comes back short only when the traversal has nothing left.

```text
0x01                                      format version
varint itemId, depth, offset, depthCut (0|1), groupCount
per (level, parentId) group:
  varint level, zigzag(parentId - itemId), idCount
  zigzag varint per ID: delta from the previous ID, the first from parentId
varint storyId (0 = none or unresolved)
  if non-zero: varint author byte length, then the author as UTF-8
```

Decisions:

- **Explicit frontier, not an offset.** HN re-ranks `kids` continuously; an offset into a ranked list would skip or repeat comments between pages. The frontier names the exact comments still owed, and the server keeps no session state.
- **Packed frontier, both formats decoded.** `nextCursor` renders on both response surfaces, and as decimal JSON in base64 it cost about 12.5 characters per frontier ID — on a wide thread's first page, more than the comments it pages. Varint deltas bring it to about 3. The decoder still reads the JSON format earlier releases issued, `limit` included, through the same checks, so a caller paging across an upgrade keeps its place; rejecting it would turn a call that resumed into an error. Anything else — an unknown format byte, a truncated payload, trailing bytes, a state that fails validation — is `invalid_cursor`. Every count the payload claims must be backed by its bytes, so decoding stays linear in the cursor's length. The tool decodes cursors itself rather than through the framework's `decodeCursor`, which writes a second log record carrying the caller's whole cursor.
- **Read the way 0.5.21 read it.** 0.5.21 decoded with lenient base64 (`-`/`_` mapped to `+`/`/`, then `Buffer.from(…, 'base64')`, which takes padding or none, skips characters outside the alphabet — whitespace among them — and stops at the first `=`), then parsed the payload as UTF-8 with invalid bytes replaced, so whitespace before `{` or between tokens and invalid UTF-8 inside a key it ignores all resumed. Both formats keep exactly that transport, so every string 0.5.21 accepted decodes to the same state — checked differentially against its decoder — and the two formats tolerate the same things. Strictness lives in the payload's structure, not the characters around it.
- **A length bound.** A cursor longer than 150,000 characters is `invalid_cursor` before it is read. That is over four times the longest a real thread issues: 33,604 characters for a 0.5.21 JSON cursor and 8,990 packed, both at depth 10 on HN's most-commented story.
- **Failed comments lead the next cursor.** They stay listed in `failedIds` and are retried first when the caller continues, never skipped. With no cursor to continue, the retry is the same call again, or the ID as `itemId`.
- **A rate limit ends the call.** A 429 stops the batch (see Batch Fetching) and nothing further is fetched — every deeper level would pay its own retry ladder. The cursor resumes from the failed items.
- **One 50-second budget per call.** Every request a call chains — the root, the story lookup, poll options, every batch, each attempt and backoff — shares one deadline 50 s after the call starts, so hung fetches cannot stack retry ladders (47 s each) in series past the MCP SDK client's 60-second default. One worst-case ladder (48.75 s with jitter) still fits, so a single hung fetch settles as it did. The walk sends no batch with less than one request timeout (10 s) left: an entry held back stays in `nextCursor` at no cost, and a fetch the budget does cut has had a full attempt to answer, so `failedIds` does not fill with healthy requests cut after a second. A slot the budget cut in flight or left unstarted is a failure: it is listed in `failedIds` and leads `nextCursor`, and a cut on the last batch still issues a cursor. Stop precedence before each batch is `rate_limited` → `count` → item ceiling → `time`; a 429 in a batch the budget also cut, or a `Retry-After` longer than the budget left, reports `rate_limited` with its wait. Cost: one hung comment in the first batch ends that page after the batch (24 comments and a cursor at 47 s) where the page would otherwise fill. `hn_get_stories` and `hn_get_user` run under the same budget.
- **Per-call item ceiling.** One call examines at most 1,000 frontier items, so a frontier of dead or deleted comments — or a crafted cursor — cannot run unbounded upstream fetches.
- **Omitted cut comments are named where they are met.** The cursor carries the depth cut as one flag, so the page where it runs out cannot tell which comments the cut fell below, or whether any of them was shown. Naming each omitted one on the page that meets it keeps every cut subtree reachable without widening the cursor. A page that reports a carried cut and shows no comment with replies of its own points back to the earlier pages, rather than claiming one is shown.
- **Ten names below depth 10, all of them at 10.** Below the depth cap the `notice` names the first 10 and counts the rest, since a larger `depth` reaches every one. At the cap an ID is the only way into those replies, so every one is named, bounded by the 1,000 items one call examines.

#### OP on a comment root

A comment names only its `parent`, so for a comment root the tool follows `parent` links up to the first item that is not a comment — the story or poll — one request per link, at every `depth`. That item becomes `item.storyId`, supplies `item.storyTitle` and `item.storyUrl`, and `isOp` compares each reply with its author. The walk already fetches the story, so the first page costs no extra request. Story, poll, job, and poll-option roots make no extra request: `isOp` compares with the root's own author.

The lookup never fails the call. A failed or missing ancestor, an ancestor with no `parent`, 64 links without reaching a story, or the time budget leaves `storyId`, `storyTitle`, and `storyUrl` out and marks no reply `isOp`; a story with no author keeps `storyId` and marks none, and a deleted story keeps `storyId` with no `storyTitle`. Each case puts a sentence in `notice`, and a failed ancestor stays out of `failedIds`, which lists only items whose replies the response is missing. A 429 while looking takes the poll-option path: nothing more is fetched, and `nextCursor` resumes when the root has replies and `depth` is at least 1; otherwise the `notice` names the wait before calling again. A cancellation propagates.

Decisions:

- **Firebase `parent` walk, not Algolia.** Algolia's `story_id` costs a constant two requests, but it has no record of a deleted comment, and `/items/<id>` returns the comment's whole subtree (287 KB for one top-level comment of a 3,090-comment story). The walk covers deleted and dead roots and ancestors, stays on one upstream, and costs one small request per level.
- **A 64-link ceiling and one 20-second budget.** The deepest comment in 22 of HN's largest threads is 32 links below its story; the ceiling doubles that. Every link, retry, and backoff shares one deadline counted from the start of the call, so a slow root fetch leaves the lookup less time instead of stretching the call toward the 60-second client timeout. The 20 seconds are the lookup's slice of the call's 50-second budget, leaving the traversal at least 30.
- **The cursor carries the story.** A continued page marks against the story the first page found, author included, without walking up again. A cursor issued before the story was found, or by a release that did not carry one, looks again. A story the cursor names is ignored for any root that is not a comment.
- **A continuation page refetches the story item, best-effort.** The cursor format is unchanged and carries the story's id and author only, so a continuation page fetches that one item for its title and URL, and `item` matches on every page. The fetch runs within the lookup's 20-second slice; a failed or missing story leaves both fields absent and puts a sentence in `notice` (HN has no record of the story, or its title and link could not be loaded, with the call that fetches them), with no `failedIds` entry. A 429 ends fetching as one during the lookup does and says only that the title and link did not load, and the stop sentence names the wait; a cancellation propagates. `isOp` still marks against the author the cursor supplied, never the refetched item's. Carrying title and URL in the cursor would repeat both strings in every continuation (both response surfaces, then the request) and change the packed format.
- **The depth-0 cut is read from `kids` alone, with no cursor.** The root's `kids` are known without a request, so a root whose replies are all dead or deleted still reports the cut, as a returned comment does at other depths. There is no frontier to continue from, so `nextCursor` stays absent and a larger `depth` is the lever.
- **Omit, never `false`.** `isOp` stays `true`-or-absent; an unknown story author omits it, and the `notice` is what says the marks are missing.

### `hn_get_user`

Fetches an HN user profile and optionally resolves one page of their submissions into full items. Without `includeSubmissions`, returns just the profile. `submissionOffset` moves the page window, so a prolific account's older history stays reachable rather than being capped at the first `submissionCount` IDs.

**Input**

| Field | Type | Default | Notes |
|:------|:-----|:--------|:------|
| `username` | string | — | Required. Trimmed, one leading `@` dropped (`@pg` looks up `pg`), case-sensitive. A name blank after that, holding whitespace (a display name, not an account name), or containing a Firebase Realtime Database forbidden path character (`.`, `#`, `$`, `[`, `]`, `/`, or non-whitespace ASCII control characters `U+0000`–`U+0008`, `U+000E`–`U+001F`, `U+007F`) fails `invalid_arguments` before any upstream call, naming the offending character (`U+XXXX` for control characters). `tools/list` still advertises `{ "type": "string", "minLength": 1 }` with no `pattern`. |
| `includeSubmissions` | boolean | `false` | |
| `submissionCount` | integer ≥ 1 | `10` | Page size. At most 50 are served per call; a larger value is served at 50 (see Per-call Caps). Ignored without `includeSubmissions` and for a user with no submissions. |
| `submissionOffset` | integer ≥ 0 | `0` | Submissions to skip, counting back from the most recent. Unbounded — a 15k-submission history is walkable. |

**Output**

| Field | Type | Notes |
|:------|:-----|:------|
| `user.id` | string | |
| `user.karma` | number | |
| `user.created` | number | Unix seconds. |
| `user.about` | string? | HTML stripped; italics come back as `*…*` (see HTML Handling). |
| `user.totalSubmissions` | number | Full history length, not the page size. |
| `submissions[]` | array? | `id`, `type`, `childCount`, and optional `parent` (comments), `poll` (poll options), `title`, `url`, `text`, `score`, `time`, `descendants`. `childCount` is the item's direct reply count (`kids?.length ?? 0`), dead and deleted replies included and poll `parts` excluded; on stories and polls, `descendants` is the full live-comment count while `childCount` is direct top-level replies. `text` is whole, HTML stripped, with italics as `*…*` (see HTML Handling). Absent when `includeSubmissions` is false or the user has never submitted; empty when the window holds no live items. |

**Enrichment**: `submissionOffset` echoes the applied offset; `notice` names the window and the next offset while more remain, or reports the valid range when the offset is past the end; a `submissionCount` above 50 adds its served-at-50 sentence to the `notice` in every window, the last and a past-the-end one included, and `submissionCount` is neither clamped nor mentioned when it is ignored; `truncated` / `shown` / `cap` fire only when submissions remain beyond the page, with `cap` the page size served. Submissions whose fetch failed after retries or ran past the call's 50-second time budget are listed in `failedIds`, and the `notice` names them with the retry (same `submissionOffset`, or the ID to `hn_get_thread`) and, when the budget cut any, says so, and names the wait when a 429 failed any; a window where every submission failed throws its dominant cause instead (see `settlePage` under Batch Fetching). Submissions dropped as deleted, dead, or missing are counted by kind in the `notice` on every page that drops any, a final window included (`3 of the 40 submissions in this window are omitted: 2 deleted, 1 dead.`; see Dead and Deleted Items), after the page-state sentence and with no next-offset hint on a final window. A final window with none live opens `No live submissions in this window (submissionOffset:<offset>, total:<total>).` before that count. `notice` is absent only when the page reaches the end of the history with every submission in its window live and loaded and `submissionCount` not above 50, or when no submissions were resolved (`includeSubmissions` false, or a user with none). The user fetch and every submission fetch share that budget, counted from the call's start.

**Errors**: `user_not_found`, `upstream_no_response` (every submission in the window failed, none with a 429, and no answer from the HN API was the most common failure), `retry_deadline_exceeded` (the user fetch's retries ran past the call's 50-second budget), plus the five upstream reasons. Blank usernames, names holding whitespace, and names carrying Firebase Realtime Database forbidden path characters (`.`, `#`, `$`, `[`, `]`, `/`, `U+0000`–`U+0008`, `U+000E`–`U+001F`, `U+007F`) fail schema validation (`invalid_arguments`, naming the offending character, `U+XXXX` for control characters) before any upstream call instead of reaching Firebase and surfacing as `upstream_rejected`.

### `hn_search_content`

Wraps Algolia's HN Search API. Supports relevance-sorted and date-sorted search with tag and numeric filters, by keyword, by filters alone, or both.

**Input**

| Field | Type | Default | Notes |
|:------|:-----|:--------|:------|
| `query` | string? | — | Trimmed; a supplied blank is rejected at the schema. Omit for a filter-only search, which needs at least one of `tags`, `author`, `storyId`, `parentId`, `minPoints`, `minComments`, or a `dateRange` bound — `sort`, `count`, `page`, and `view` don't count. Algolia handles stemming and relevance, and requires every token. A query in which Algolia finds no searchable term, as in `!!!` or a lone `&`, fails `query_without_terms` instead of running as a filter-only search. Matching is typo-tolerant and the last term also matches as a prefix (`zig` matches Zigbee); a term in double quotes matches exactly (`"zig"`), and `-` before one excludes it (`"zig" -devlog`). A `-` before a phrase or a dotted host (`-"release notes"`, `-ziglang.org`) makes Algolia match nothing; excluding each of its words instead (`-release -notes`) drops every hit holding any one of them. A URL alone — no whitespace, and either starting with `http://`, `https://` (either followed by an optional `www.`), or `www.` (case-insensitive) with characters after it, or a dotted host followed by `/` such as `en.wikipedia.org/wiki/Zig` — is searched without its leading scheme and `www.`, so a page submitted under the other scheme or without `www.` still matches, keeps its quote marks as typed, and sends `typoTolerance=false` and `queryType=prefixNone` on both `/api/v1/search` and `/api/v1/search_by_date` so near-miss digits or longer prefix words do not match. URLs are still matched by their tokenized words rather than phrase-quoted, so another page holding all of those words can still appear. Bare prefixes (`http://`, `https://`, `www.`, `https://www.`), bare domains without `/`, quoted URLs, and URLs with other words are not URLs alone and keep default matching. When the URL's path holds non-ASCII characters or parentheses, the `notice` offers its other spelling to search too: their escapes decoded when it holds any, else its non-ASCII characters percent-encoded with its parentheses left raw, or its parentheses encoded when it holds no non-ASCII character. None is offered when that spelling, prepared as a query, would be over 512 bytes. The server only suggests it (see Decisions). Outside a URL alone, double quotation marks that pair up (`“zig”`, `„zig“`, `«zig»`, `＂zig＂`) are sent as `"`, the only quote Algolia reads; a pair is an opening mark and the next closing mark after it, so an unpaired mark, such as the inch mark in `27” monitor vs 32” monitor`, stays. When the straight quotes pair up, each straight pair is skipped whole, so both a typographic mark inside one (`"27” monitor"`) and a typographic pair that crosses one (`“rust "async" runtime”`) stay as typed (keeping exact matching on the inner straight-quoted phrase, while clean typographic pairs after a crossed one still map to `"`); with an odd count, a straight quote can pair with a typographic mark (`"zig”` is sent as `"zig"`). In any query, a `-` that follows punctuation and precedes a letter, mark, or number (`v=-abc`, `/-10x`, `zig,-devlog`) is dropped; a `-` at the start or after whitespace is the exclusion operator and stays. The string sent, and the output `query`, are the result of those rewrites. It is checked at 512 UTF-8 bytes, the most Algolia accepts: a longer one fails `query_too_long` before any request. Dropping required tokens only widens the match; a bare domain can widen past the 1,000-hit window (`paulgraham.com` matches about 1,800 stories), where `tags`, `searchIn`, and `dateRange` still narrow it. |
| `searchIn` | `('title' \| 'url' \| 'text')[]?` | — | Non-empty array (`.min(1)`), deduplicated preserving order, mapped to Algolia `restrictSearchableAttributes` (`title` → `title`, `url` → `url`, `text` → `story_text,comment_text`). Omit to search all fields. Requires `query` — filter-only searches with `searchIn` fail `search_in_requires_query` before any upstream call. Composes with the URL rewrites when `query` is a URL alone. With `parentId`, restricting to `title` or `url` matches nothing, since comments match only `text`. `story_title` and `story_url` are not searchable on the HN index, so comments match only `text` (`title` or `url` with `tags: "comment"` returns 0 hits) and jobs match only `title` or `url` (job descriptions are not searched). |
| `tags` | enum `story \| comment \| poll \| job \| ask_hn \| show_hn \| launch_hn \| front_page` | — | Single tag. Omit to search all types. `pollopt` is left out as a filter: Algolia's poll-option records carry no text and no parent poll. Untagged searches still return them, through `author`, `dateRange`, and `minPoints` (an option's points are its votes), typed `pollopt`. `front_page` is Algolia's tag for the stories on the front page right now (about 30); a story loses it when it drops off, and no filter selects past front pages. The nearest proxy is `story` with `dateRange` and `minPoints`; without a query, the default `relevance` sort ranks by points. Unadvertised `inputAliases`: `type`, `content_type` → `tags` (`inputSchema` unchanged; collisions fail `invalid_arguments`). |
| `author` | string | — | Trimmed and stripped of one leading `@` (`@pg` searches `pg`), then sent as Algolia's `author_<name>` tag, which matches the HN username exactly and case-sensitively (`animats` finds nothing by `Animats`). The server can't recover the casing: HN's and Algolia's user endpoints are case-sensitive too, and an author-restricted query misses short names, so an empty author-filtered first page names the casing rule and `hn_get_user`, which answers `user_not_found` for a mis-cased name. A name that still holds whitespace is a display name, not an account name, and fails `invalid_arguments` before any upstream call, as does one holding `,` or `)`, which Algolia reads as filter syntax (see Decisions). Omit rather than passing a blank string, which fails the same way, as does `@` alone. Uses `searchAuthorInput`, which lacks `hn_get_user`'s Firebase forbidden-character check: any other character an HN username cannot hold still returns zero hits. Algolia tags a record that names no author `author_None`, so `None`, which no HN account uses, returns those records, each without `author`. |
| `storyId` | positive integer | — | Sent as a `story_<id>` tag, ANDed with the other tags. Takes a story or poll root id: `hits[].storyId`, a poll hit's own `id` (poll hits carry no `storyId`), or from `hn_get_thread` the root's `id`, or its `item.storyId` when the root is a comment. A comment id matches nothing. With `tags: "comment"` it searches every comment in the discussion, replies to replies included; `parentId` narrows that to one level. |
| `parentId` | positive integer | — | Sent as the numeric filter `parent_id=<id>`, ANDed with the other filters, with no tag added: the direct replies to one story, poll, or comment, matched against `hits[].parentId`. One level only, such as the top-level comments of a story (the postings in a "Who is hiring?" thread) or the replies to one comment. Only comments carry a parent, so it fails `parent_id_comments_only` with `tags` other than `"comment"`, `minPoints`, or `minComments`. `totalHits` counts live replies only: dead and deleted comments are not in the search index, so it can read below the `childCount` `hn_get_thread` reports. |
| `sort` | enum `relevance \| date` | `relevance` | |
| `dateRange` | `{ start?, end? }` | — | ISO 8601 bounds (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or `YYYY-MM-DDThh:mm[:ss[.sss]]` with optional `Z` / `±hh:mm`), advertised as a `pattern`; calendar-invalid values are rejected at the schema. Converted to `created_at_i>start` and `created_at_i<end`, so both bounds are exclusive; date-only and offset-less values read as UTC. At least one bound, and `start` before `end`, compared as exact instants to the millisecond. |
| `minPoints` | integer ≥ 0 | — | Stories and polls only, including the `ask_hn`, `show_hn`, `launch_hn`, and `front_page` subsets — Algolia stores `points: null` on comments and jobs, so any `points>=N` filter drops them. Rejected with `tags: "comment"` or `"job"`, or with `parentId`. |
| `minComments` | integer ≥ 0 | — | Stories and polls only, including the `ask_hn`, `show_hn`, `launch_hn`, and `front_page` subsets — Algolia stores no `num_comments` on comments, jobs, or poll options, so any `num_comments>=N` filter, 0 included, drops them and an untagged search returns only stories and polls. Rejected with `tags: "comment"` or `"job"`, or with `parentId`. Filters; does not sort. |
| `count` | integer ≥ 1 | `10` | Served up to `1,000`, Algolia's 1,000-hit per-search ceiling; a larger value is served at 1,000 (see Per-call Caps). `count: 1000` on `page: 0` returns the entire reachable result set in one call; pair large counts with `view: "compact"` to keep payloads small. Unadvertised `inputAliases`: `limit`, `hitsPerPage`, `numResults` → `count` (`inputSchema` unchanged; collisions fail `invalid_arguments`). |
| `page` | integer ≥ 0 | `0` | Counted in pages of `count` hits, so a `page` sent without `count` counts in pages of 10. |
| `view` | enum `full \| compact` | `full` | `compact` omits `text` and `highlights.text`. `full` includes every field. |

**Output**

| Field | Type | Notes |
|:------|:-----|:------|
| `hits[].id` | number | HN item ID — chains to `hn_get_thread`. |
| `hits[].type` | enum? | `story \| comment \| poll \| pollopt \| job`: the first `_tags` entry among those five, so `ask_hn`, `show_hn`, `launch_hn`, and `front_page` hits are stories. Absent when no tag names a type; never inferred from `title` or `storyId`. A poll option's `story_<id>` tag, which some older records carry, names the option itself, so no parent is read from it. |
| `hits[].title` | string? | Present for stories, polls, and jobs, unless the record carries none. |
| `hits[].url` | string? | |
| `hits[].domain` | string? | Bare hostname from `url`. |
| `hits[].author` | string? | Absent when the record names no author. HN left about 26,900 items bare, nearly all of them stories with no title, author, or creation time, and Algolia indexes them, so a search of such a story's thread by `storyId` returns one. |
| `hits[].points` | number? | |
| `hits[].numComments` | number? | |
| `hits[].childCount` | number? | Comment hits only (`type === 'comment'`): direct reply count (`children?.length ?? 0`, `0` when none), dead and deleted replies included, as of the record's last indexing (`indexUpdatedAt`). Present under both `full` and `compact`; call `hn_get_thread` with the hit's `id` for current replies. Absent on stories, polls, jobs, poll options, and untyped hits. |
| `hits[].createdAt` | string? | ISO 8601. Absent when the record carries none. |
| `hits[].indexUpdatedAt` | string? | ISO 8601: when the search index last wrote the hit's record (Algolia's `updated_at`), not when the author edited the item or a score was sampled; records years old share the day of a bulk re-index, so an old value does not mean `points` or `numComments` are out of date. `hn_get_thread` at depth 0 reads current values. Absent when the record carries none. |
| `hits[].storyTitle` | string? | Parent story title for comment hits. |
| `hits[].storyId` | number? | Equals `id` for story hits; the root story for comment hits. Absent for polls, poll options, and jobs — a poll's own `id` is its discussion root. |
| `hits[].parentId` | number? | Comment hits only: the item the comment replies to — its story's id for a top-level comment, otherwise the parent comment's id, which `hn_get_thread` reads and the `parentId` input filters on. |
| `hits[].storyUrl` | string? | Comment hits only: the external link URL of the comment's story. Absent when the story is a text post with no link. |
| `hits[].text` | string? | Body text, HTML stripped, with italics as `*…*`: `comment_text`, else `story_text`, else `job_text`. Job bodies arrive only in `job_text`, which Algolia neither searches nor highlights, so `highlights.text` never carries one. A poll's text and a poll option's text are not in the search index, so poll and poll-option hits never carry `text` even when the item has some; `hn_get_thread` reads it. Whole under `view: "full"`; always absent under `view: "compact"`. |
| `hits[].highlights` | object? | `title`, `text` (both `<em>`-marked; a literal `<em>` typed by the author is indistinguishable from a marker), and `matchedWords`. `text` is the matched body in full — the same text as `text` plus its markers, italics as `*…*` — not a snippet. It is absent when Algolia returned no highlight for the body, which does not mean the body lacks the query terms: Algolia leaves some bodies that hold every term unhighlighted. Always absent under `view: "compact"`, where `matchedWords` still lists the matched terms. The object as a whole is absent when Algolia returned no highlight and no matched terms for any field, so on such a hit `matchedWords` is absent too. |
| `query` | string? | The query exactly as searched, after the rewrites the `query` input describes: a URL alone without its leading scheme and `www.`, paired typographic double quotes outside a URL that neither sit inside nor cross a straight-quoted pair as `"`, and each `-` glued to punctuation dropped; the `content[]` heading reads from it. Absent for a filter-only search. |

**Enrichment**: `criteria`, `totalHits` (Algolia's `nbHits`, passed through), `totalHitsExact`, `page`, `totalPages`, and `reachableHits`, plus `truncated` / `shown` / `cap` (same as `criteria.count`) only while more pages remain (`page + 1 < totalPages`), with a `notice` naming the next `page` and, on page 0 when `count < 1000`, `raise count (max 1000)` at `page: 0` as the alternative (on a later page a larger `count` would move every page boundary). The last page Algolia serves carries none of the three. `page` counts in pages of `count`, so every page the `notice` names comes with the `count` the search ran at unless that is the default 10: sent as written, the next-page lever continues at the first hit not yet returned. An empty page gets a `notice`: past the end it names the last valid page (`totalPages - 1`) and `page: 0` to start over — one lever when the search has one page, where the two are the same — or `page: 0` alone when the last page is unknown; an empty first page names the applied filters to relax (`searchIn`, `tags`, `author`, `storyId`, `parentId`, `minPoints`, `minComments`, `dateRange`), and the `storyId` source or the one-level reach of `parentId` when one was set.

- **Applied criteria.** `criteria` records what the search ran with, on every successful page, empty and past-the-end pages included: each filter that was set (`searchIn`, `tags`, `author`, `storyId`, `parentId`, `minPoints`, `minComments`, `dateRange`), then `sort`, `count`, and `view` with their defaults filled. Unset filters are absent. It is built from the params passed to `hn.search`, so `searchIn` is the deduplicated array preserving order, `author` is the name as searched (trimmed, one leading `@` dropped), and `count` is the page size sent; `dateRange` holds the exclusive bounds as applied, in ISO 8601 UTC at whole seconds (start rounded down, end rounded up), from the same conversion that builds the request's `numericFilters`. `query` stays an output field and `page` its own enrichment field. The `content[]` trailer renders it as one `**criteria:**` line (with `searchIn` first when present, and `author` escaped inside its quotes); `structuredContent` keeps it raw. `ctx.enrich.echo()` was not used: it takes one string and renders it unescaped.
- **Count exactness.** `totalHitsExact` reads `exhaustive.nbHits`, else `exhaustiveNbHits`. Algolia flags keyword searches and broad filter-only searches as estimates, and those estimates can be off by orders of magnitude (all comments: about 300,000; one UTC day alone: 9,891, exact). With `totalHitsExact: false` the next-page `notice` reads "of about N". The field is omitted when Algolia sends neither flag, and on a page past the ceiling, where Algolia flags its `nbHits: 0` as exact. Exactness is a field rather than a notice because nearly every keyword search would otherwise carry one.
- **Capped coverage.** Algolia serves at most 1,000 hits per search, and `nbPages` already reflects that ceiling. `reachableHits: 1000` appears on every page of a search whose `totalHits` exceeds it; an exact count can still be capped. The last page served of such a search sets no `truncated`, which means only that another page exists; its `notice` names the ceiling, the total, and narrower `dateRange` windows to reach the rest. A page that straddles hit 1,000 returns only the remainder and counts as that last page. Below the ceiling, an out-of-range page keeps the real `nbHits` / `nbPages` with zero hits; past it, Algolia answers `nbHits: 0`, `nbPages: 0`, which is why the last valid page can be unknown.
- **One notice.** `notice` is last-wins in the framework, so the handler composes one string: the page-state sentence first (next page, capped coverage, past the end, or what to relax — with `searchIn` listed first among `appliedFilters` on an empty first page), then sentences the inputs call for, in input order — `query`, `tags` (with `front_page`, that it covers only the current front page, on an empty first page or whenever `dateRange` is set), `author` (the exact-casing rule, on an empty first page), `storyId` (where to get one, on an empty first page), `parentId` (that it matches direct replies only, never replies to replies, and that `storyId` with `tags: "comment"` reaches every comment in a discussion, on an empty first page), and `count`, last (served at 1,000, on every page, the last included). The `query` sentences run in the order the rewrites ran, each quoting its value in a code span: the dropped URL prefix on every page; on an empty first page for any `urlAlone` query (scheme-first, `www.`-first, or host-first — bare prefixes such as `https://`, `http://`, `www.`, or `https://www.` are not URLs alone), that submissions often omit `#fragments` and tracking parameters; the URL's other spelling to search too, on every page; each hyphen dropped, named by the span from its punctuation to the end of the word after it, with how to exclude a word instead (a space before its `-`); and what Algolia reports it excluded, read from the `parsedQuery` of the one search response — each phrase or host first, which Algolia writes in quotes, with the fact that a search excluding one matches nothing, how to drop its hits instead (a `-` before each of its words), and the quoted form that searches for it; then each word, with the quoted form that searches for it. Algolia omits `parsedQuery` past the 1,000-hit ceiling, so a page there names no exclusions. None replaces another.

**Errors**: `invalid_date_range` (a `dateRange` with no bound, or `start` not before `end`), `min_points_unscored_type` (`minPoints` with `tags: "comment"` or `"job"`, checked before `minComments`; with `minComments` set too, its hint names both filters to drop), `min_comments_unscored_type` (`minComments` with `tags: "comment"` or `"job"`), `parent_id_comments_only` (`parentId` with `tags` other than `"comment"`, `minPoints`, or `minComments`, checked before the two `min_*` reasons, so a call with `parentId` never gets one of them; one reason for all three, and the message names every conflict the call holds), `search_in_requires_query` (`InvalidParams`, `severity: 'notice'`; `searchIn` supplied without `query`, checked before `missing_query_or_filter`), `missing_query_or_filter` (no query and no filter), `query_too_long` (`InvalidParams`, `severity: 'notice'`; the query as sent is over 512 UTF-8 bytes), `query_without_terms` (`InvalidParams`, `severity: 'notice'`; Algolia found no searchable term in `query`, so its answer is the filters' own result rather than the search asked for), plus the five upstream reasons. The seven input checks run in the handler, before any upstream call, so each carries its declared reason and recovery hint; a schema refinement would surface only as `invalid_arguments`. `query_without_terms` is decided after the one search request: a query is sent with `getRankingInfo=1`, which makes Algolia return `parsedQuery`, and an empty one means no term was found. Algolia omits `parsedQuery` past the 1,000-hit ceiling, which says nothing about the query, so a page past it is not rejected. Its recovery names the way out: omit `query` (and `searchIn`) to search by the filters already set, or set one. Only an omitted `query` enables a filter-only search: a supplied blank still fails at the schema, following the rule that a supplied-but-empty value is rejected rather than read as omitted. A bare `dateRange: {}` fails as `invalid_date_range`, not `missing_query_or_filter`.

#### Result projection

Algolia's `_highlightResult` repeats the matched field's full value with `<em>` markers, so a long comment can arrive twice per hit — once as `text`, once as `highlights.text`. `view: "compact"` drops that pair and keeps everything else, including `matchedWords`, so a caller can scan many results and then pass a hit `id` to `hn_get_thread` for the body.

The projection is applied to the hit before either output surface is built, so `structuredContent` and `content[]` stay equivalent by construction — compact is an explicit projection, not a render-time truncation. `full` remains the default so existing callers are unaffected.

Decisions:

- **`min_comments_unscored_type` beside `min_points_unscored_type`.** Both filters are rejected with the same two tags, but each reason names the filter to remove, so the recovery hint is exact. `minPoints` is checked first, so a call carrying both with `tags: "comment"` or `"job"` gets `min_points_unscored_type`, whose hint then names both, since dropping `minPoints` alone would only reach the `minComments` rejection.
- **`@` strip, whitespace rejection, and the per-tool character checks run in the handler's parse, not in the advertised schema.** `hn_get_user`'s `username` and this tool's `author` share a base input schema (`usernameInput` in `src/mcp-server/tools/username-input.ts`) that trims, drops one leading `@`, and rejects a blank or whitespace-holding name. `hn_get_user` wraps it with `firebaseUsernameInput`, which also rejects Firebase Realtime Database forbidden path characters (`.`, `#`, `$`, `[`, `]`, `/`, and non-whitespace ASCII control characters `U+0000`–`U+0008`, `U+000E`–`U+001F`, `U+007F`) before any upstream call — otherwise Firebase rejects `/user/<name>.json` with a 4xx status. `hn_search_content`'s `author` wraps it with `searchAuthorInput`, which rejects `,` and `)`: the name is sent as an `author_<name>` entry in Algolia's comma-separated tag list, where a `,` starts the next filter (`pg,story` searches pg's stories, `pg,-story` everything else by pg) and a trailing `)` is ignored, so either can answer for an account other than the one named. It has no Firebase check because Algolia answers every other character a username cannot hold with HTTP 200 and zero hits. Both schemas still advertise `{ type: "string", minLength: 1 }` with no `pattern` in `tools/list`, because a client validating against a `pattern` would refuse the padded and `@` forms the handler accepts. Whitespace and a leading `@` are the two shapes callers send for a display name or a handle, and no HN username starts with `@` or contains whitespace.
- **`parentId` and `storyUrl` on comment hits.** Algolia returns `parent_id` on every comment record, and `story_url` on those whose story links out (a text post's comments omit it or store `""`); a caller who wants a comment in context needs the id to read it with `hn_get_thread` (`parentId`) and the link its story submitted (`storyUrl`). Both are absent on non-comment hits rather than defaulted, and `storyUrl` goes through the same URL normalization as `url`.
- **A hyphen glued to punctuation is dropped in any query.** Algolia reads such a hyphen as excluding the word after it, so a pasted `v=-TLCGUpoD6c` would silently exclude its own id. The `notice` names each hyphen dropped and every exclusion Algolia reports in `parsedQuery`, so a deliberate exclusion that parsed differently is visible too.
- **An excluded phrase or host is named as matching nothing.** Measured across 16 queries (every `tags` value, with `author`, `storyId`, `dateRange`, `minPoints`, `searchIn`, and date sort), every one returned 0 hits, while each word excluded on its own still filtered (`zig -release -notes`: about 53,000 stories). So the `notice` says the search matches nothing and offers both ways out, a `-` before each word or the `-` inside the quotes, rather than describing the exclusion as applied.
- **Quotes are mapped in pairs.** A mark with no partner, such as an inch mark, is not a phrase quote, so it stays as typed; only an opener and the closer after it become `"`. When the straight quotes pair up, each straight pair is already a phrase Algolia reads, so it is skipped whole: both a typographic mark inside one (`"27” monitor"`) and a typographic pair that crosses one (`“rust "async" runtime”`) stay as typed — mapping either would split the inner straight-quoted phrase into mismatched pairs — while a crossed pair stays open until its closer so closer-as-opener marks (`«»`, `„“`, `＂＂`) close it cleanly and later clean typographic pairs still map to `"`. An odd count leaves a straight quote unpaired, and it pairs with a typographic mark as any opener does.
- **URL-alone lookups disable typo tolerance and prefix matching.** When `query` is a URL alone (`urlAlone`), `HnService.search` sets `typoTolerance=false` and `queryType=prefixNone` on both `/api/v1/search` and `/api/v1/search_by_date` so near-miss digits (such as another issue or version number) and longer prefix words do not match. The URL is still matched by its tokenized words rather than phrase-quoted — Algolia's tokenization splits URL punctuation, so another page containing all of those words can still appear — while bare domains without `/`, bare prefixes (`https://`, `http://`, `www.`, `https://www.`), quoted URLs, and URLs accompanied by other words are not URLs alone and keep default matching.
- **The other spelling of a URL is suggested, never rewritten into the query.** Algolia indexes a URL's percent-encoded and plain spellings as different words, and either may be how a submission was stored; rewriting would hide the submissions stored under the one the caller typed, so the `notice` offers the other one to search too. A URL holding raw non-ASCII characters is offered with them encoded and its parentheses left raw, the spelling a browser copies: of the 1,000 newest Wikipedia submissions, 65 keep parentheses raw and none encode them, so encoding both would miss most submissions of a page such as `Irish_bank_strikes_(1966–1976)`. A spelling too long to search is not offered, since searching it would only fail `query_too_long`.
- **The 512-byte check runs on the exact string sent, with no schema `maxLength`.** `maxLength` counts characters before the URL prefix is dropped and the quotes and hyphens are rewritten, so it would reject queries Algolia accepts and pass multi-byte ones it rejects. The check also runs before `clampSize` and any request, so an over-long query costs no upstream call.
- **`parent_id_comments_only` is one reason for all three conflicts.** `tags` other than `comment`, `minPoints`, and `minComments` each match no comment, and the recovery is the same (drop the filters the error names), so the message names every conflict the call holds and a caller fixes them in one retry. It is checked before the `min_*` reasons, whose recovery offers searching a scored type, a branch that `parentId` would then reject. Its own second branch, dropping `parentId`, is left out of the hint when `tags` is `"comment"` or `"job"` beside `minPoints` or `minComments`, where that drop would fail a `min_*` check.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `hn` | HN Firebase API + Algolia Search API | All tools |

Single service (`HnService`) with two internal API clients:

- **Firebase client** — `fetchItem(id, ctx, deadline?)`, `fetchUser(username, ctx, deadline?)`, `fetchFeed(type, ctx, deadline?)`, plus `fetchItems(ids, ctx, deadline?)` for concurrency-limited batches
- **Algolia client** — `search(params, ctx)` mapping to the Algolia `/api/v1/search` and `/api/v1/search_by_date` endpoints (adding `typoTolerance=false` and `queryType=prefixNone` when `urlAlone` is true)

Both are simple HTTP GET interfaces with no auth, no connection state, and JSON responses. Every request sends `User-Agent: hn-mcp-server/<version> (+https://github.com/cyanheads/hn-mcp-server)`, the version read from the server config. One service directory keeps it cohesive.

### Batch Fetching

The Firebase API has no batch endpoint — each item is a separate HTTP GET. The service layer provides:

- `fetchItems(ids)` — parallel fetch with a configurable concurrency limit (default 10), returning one slot per ID in input order: `item` (HN returned it, possibly dead or deleted), `absent` (HN answered `null`), or `failed` (the fetch failed after retries, or the deadline cut it or left it unstarted; carries the classified error)
- A per-item failure fills a `failed` slot so one bad item does not fail the batch, and callers report its ID rather than dropping it: unlike an absent item, it may load on a later call
- An `upstream_rate_limited` failure stops the batch. In-flight fetches settle, and every slot not yet started is reported `failed` with that error, so a throttled upstream costs one retry ladder, not one per remaining item
- A caller abort rethrows, ending the batch
- With a `deadline` (a `Date.now()` instant), a fetch still retrying when it passes fails its slot with a `Timeout` instead of finishing its retry ladder, and no fetch starts past it: every unstarted slot fails with one `Timeout` (`data.reason: 'deadline_exceeded'`, counted by `settlePage` as no answer), or with the rate limit when one also stopped the batch. `isDeadlineCut` tells both kinds of cut from an ordinary failure. `hn_get_thread`, `hn_get_stories`, and `hn_get_user` pass one deadline per call (`CALL_BUDGET_MS`, 50 s from the call's start; the thread's story lookup passes its own 20-second slice of it)
- `settlePage(slots)` serves the paged tools (`hn_get_stories`, `hn_get_user`): live items (each with its slot index in the requested window, so `hn_get_stories` can rank it), failed IDs, per-kind counts of the slots that answered but hold nothing to show (`deleted`, `dead`, `missing`; `omittedSentence` writes each tool's notice sentence from them, and `hn_get_thread`'s for its poll options), and, when every slot failed, a throw of the page's dominant cause: a rate-limited slot first (the earliest in input order, its error unchanged), otherwise the most frequent cause with ties going to the earliest slot. A declared upstream reason is thrown unchanged; no answer — a timeout after retries, a fetch the budget cut or never started, a connection failure — throws `upstream_no_response` (`Timeout`) carrying `itemCount` and `budgetCut`, whose recovery each tool's contract supplies. A page whose slots are all absent (`null`) is an empty success, not a failure. The dominant cause rather than the first failure's error, because the first slot is arbitrary: one stray 5xx ahead of fifty timeouts would otherwise send the caller to wait out an outage that is not the page's problem. `hn_get_thread` reads the slots itself, since it counts deleted, dead, and missing comments, carries failed ones in its cursor, and returns its root regardless
- `rateLimitSentence(slots)` words the wait for a notice when a 429 failed some slots, from the first throttled slot's `Retry-After`; `waitFor` words a single `Retry-After`, as seconds or `until <HTTP-date>` with the date escaped, and `several seconds` when the 429 carried none. `hn_get_stories`, `hn_get_user`, and `hn_get_thread` (for failed poll options and a throttled story lookup) use them

This is the performance-critical path. `hn_get_stories` fetching 30 items and `hn_get_thread` fetching 50+ comments both depend on efficient batching.

## Conventions

### HTML Handling

The HN API returns HTML in body fields: `text` and `about`, and Algolia's `comment_text` / `story_text`. Raw HTML is noisy for LLM consumption, so `stripHtml` turns each body into plain text before it reaches either output surface:

- `<p>` tags → a blank line
- `<pre><code>` → kept verbatim, leading indent included (a body's first line too), with entities decoded
- `<a href="...">` → the href alone when the link text is the href or a `...`-truncated prefix of it; otherwise `text (href)`. HN cuts long link text short and older items encode `/` in the text but not the href, so the two are compared after decoding, with highlight markers set aside and any entity the cut left partial (the `&#3` of `&#38;`) dropped
- `<i>` and `</i>` → one `*` each, in the same tag-strip pass that removes the other tags, after links are rendered, so an italic link whose text is its URL still collapses to the bare URL. HN italicizes only text its author typed between asterisks, so this restores what was typed; asterisks the author meant literally read the same, and a caller cannot tell the two apart. Italics usually mark a quotation, which is worth knowing before attributing the paragraph to its author
- All other tags → stripped, content kept
- Edges → the prose is trimmed while code blocks are masked, so a block that opens the body keeps its indentation; once the blocks are back, leading blank lines are dropped (a first line's own indent stays) and so is trailing whitespace, since HN ends each code block with a line break
- Named and numeric HTML entities → decoded exactly once; a reference to U+0000, U+0001, a surrogate, or a value past U+10FFFF decodes to U+FFFD, and a name outside the declared set (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`) stays as typed

Titles are not HTML, though some carry entities: `The <Dialog> Element` and `AT&T` arrive as typed, while items 1031 (`&#34;Remember Me&#34; …`) and 3409539 (`Apple&#8217;s …`) arrive encoded on both APIs, and Algolia encodes 26915706 as `Using &lt;details&gt; …` where Firebase sends it raw. Every title projection therefore takes `decodeHtmlEntities` alone and never `stripHtml`, so a title that looks like a tag survives. No raw HTML from a body reaches tool output.

While the strip rewrites the rest, code blocks and highlight markers are held by masks that open with U+0000 and close with U+0001. Distinct delimiters keep typed text between two adjacent masks from borrowing the close of one and the open of the next to spell a third. `stripHtml` removes both characters from its input first and decoding never produces either, so no upstream text can spell a mask: a typed `@@CODE_0@@` or `CODE_0` passes through unchanged. Each scan runs forward once, so the strip stays linear on any input.

Algolia highlight snippets keep their `<em>…</em>` markers. `stripHtmlPreservingEm` runs the same strip over the matched body (the whole body, not a snippet) and carries the markers through, including into a collapsed link, where they stay on the matched characters of the href; italics become `*` around them, so `<i><em>x</em></i>` reads `*<em>x</em>*`. A title snippet is entity-decoded between its markers and never tag-stripped, so a decoded `&lt;em&gt;` joins the markers it cannot be told from. `<em>` is the only marker on both surfaces: `format()` sees only the validated output, so a literal `<em>` typed inside a title snippet or the matched body is indistinguishable from a marker, and the `highlights` descriptions say so.

Algolia writes each highlight value with the field's numeric references decoded (`&#60;` as `<`, `&#x27;` as `'`) and its named ones as typed, so an author's `&#60;--- Me ---&#62;` would reach the strip as a tag, and an `&#38;lt;` would be decoded twice. `HnService.search` puts every decoded reference back from the hit's own copy of the field (`restoreNumericReferences`), in one walk of both strings, before any tool reads the value; a value that does not line up with its field stays as Algolia sent it.

### Dead and Deleted Items

The API returns `dead: true` and `deleted: true` on items. Policy:

- **Deleted items** — omit entirely. They have no useful content (fields are stripped by HN).
- **Dead items** — omit by default. Dead items are flagged/killed by mods or filters; including them adds noise. If a future use case warrants it, add a `showDead` flag.

This policy covers items resolved into a list — comments, feed stories, submissions. Two things are shown and marked instead: the root an `hn_get_thread` call asked for (`deleted: true` / `dead: true`, a `[deleted]` / `[dead]` heading marker, and its replies still walked), and a poll's options, where dropping a deleted one would misstate the poll.

An omitted comment's replies are still walked. `hn_get_thread` queues a dead or deleted comment's `kids` as it does a live comment's, so its live replies come back at their true `depth` with `parentId` naming the omitted comment, and an omitted comment with replies at the last allowed level reports the depth cut. Since no response shows that comment, the `notice` names its ID as the `itemId` to drill into, on the page where the walk meets it. The omitted comment costs nothing against `maxComments` or `totalLoaded`, but counts toward the per-call item ceiling and the notice's dropped counts. HN's `descendants` counts those replies and never a dead or deleted comment, so paging a thread to the end reaches `descendants`, less what lies below the depth limit. Omitting the comment rather than listing a placeholder keeps `comments.length` equal to `totalLoaded` and comparable with `totalAvailable`; a caller that needs the omitted comment passes its ID as `itemId`.

Absent items (HN answers `null`: no item under that ID) are also filtered, and every tool counts them. `hn_get_thread` counts missing comments with its deleted and dead ones (`2 deleted, 1 dead, 1 missing — omitted from this view.`, the missing count only when above 0) and missing poll options in a sentence of their own (`1 of the 4 options in this poll is omitted: 1 missing.`). On the paged tools, `hn_get_stories` and `hn_get_user`, every page that drops items counts them by kind in `notice`, final pages included: `<n> of the <window> items on this page are omitted: <kinds>.` for stories, `<n> of the <window> submissions in this window are omitted: <kinds>.` for submissions, where `<kinds>` lists `deleted`, `dead`, and `missing` in that order with zero counts left out (`2 deleted, 1 dead`). The sentence follows the page-state sentence, which on an empty page is the one naming the offset and total. An item flagged both deleted and dead counts once, as deleted, as in `hn_get_thread`; a failed fetch is never counted, since `failedIds` and the failure sentence report it, so live, omitted, and failed together make up the window. A drop is not a pagination gap: a final page with drops carries the count and no `truncated`, `shown`, `cap`, or next-offset hint. The count lives in `notice`, which reaches both surfaces as `hn_get_thread`'s dropped counts do, rather than in an output field. A fetch that failed is not filtered with them: it is reported by ID in `failedIds` (see Batch Fetching), since the item may exist and load on a later call.

Pagination advances by the requested window, not by the live-item count — otherwise a window full of dead items would be re-fetched forever. `hn_get_thread`'s cursor advances the same way: every visited item leaves the frontier, live or not.

### Per-call Caps

The tools that fetch each item individually, and the search, hold their size inputs (`count`, `submissionCount`, `maxComments`, and `depth`) to a per-call cap. Each input takes any whole number from 1 (`depth` from 0), and a value above its cap is served at the cap rather than rejected: a caller cannot know a cap in advance, one clear reading of `count: 1001` is as many as the call can serve, and every tool already has a lever that reaches the rest (an offset, a cursor, a narrower date window, or a deeper comment as `itemId`), so a rejection would only cost a round trip. Zero, negative, fractional, and unsafe integers (above 2^53 − 1) are rejected. With `HN_CLAMP_LIMITS=false`, each input instead advertises its cap as the schema `maximum` and rejects anything above it as `invalid_arguments`. The mode is read from the parsed server config on every schema parse and JSON Schema conversion, because tool schemas are built at import, before `setup()` has parsed the configuration; `src/mcp-server/tools/size-input.ts` holds the schema (`sizeInput()`), the clamp (`clampSize()`), and the notice sentence (`servedAtCap()`).

| Tool | Input | Cap | Rest via |
|:--|:--|--:|:--|
| `hn_get_stories` | `count` | 100 | `offset` |
| `hn_search_content` | `count` | 1,000 | `dateRange` windows; the cap is all Algolia serves of one search, so no `page` follows it |
| `hn_get_user` | `submissionCount` | 50 | `submissionOffset` |
| `hn_get_thread` | `maxComments` | 200 | `nextCursor` |
| `hn_get_thread` | `depth` | 10 | a depth-9 comment's id as `itemId` |

- **Served window.** On the clamped tools, the call serves the first cap's worth of the window the caller asked for, and `cap` reports the size served. On the offset-paged tools that is the same offset with the size clamped; on `hn_get_thread`, the walk runs with `maxComments` and `depth` clamped, and the cursor carries the depth served, so no issued cursor exceeds 10 and one that claims more is `invalid_cursor`.
- **Disclosure.** Every clamped call says so in its `notice` (`count 150 is above the per-call cap of 100, so this call served count: 100.`), terminal pages included, and writes one info log line and adds one to the counter `hn.input.clamped`, whose attributes are the tool and the parameter, never the requested value, which the caller chooses and which would mint a series per value. Each clamped tool phrases the sentence through `servedAtCap()`.
- **Ignored inputs are not clamped.** An input the call does not use is never clamped or counted: `depth` beside a `cursor`, `maxComments` at `depth: 0`, `submissionCount` without `includeSubmissions` or for a user with no submissions.
- **Thread limits.** On `hn_get_thread` the sentence sits beside the stop or cut that the size caused, otherwise at the end of the `notice`, depth first. For `maxComments` it rides a `count` stop, between "Stopped at maxComments 200" and the `nextCursor` lever. For `depth` it rides the depth-cut notice, before the lever that names a depth-9 comment to pass as `itemId`. A cursor's depth applies over the one passed with it, so the sentence appears on a cursor page only where a carried cut is reported, the cursor carries 10, and the depth passed again is above 10.
- **Page size is the caller's count under its per-call cap, never a byte cut.** A byte cut moved page boundaries with record length and withheld text the caller asked for, while the heaviest whole Firebase-capped page stays under half a megabyte per response surface (200 comments about 255 KB, 50 submissions about 172 KB) and `hn_search_content` at `count: 1000` full-view comment pages runs roughly 1 MB per surface. The defaults carry the record size instead: `hn_get_thread` serves `maxComments` 25 and `hn_search_content` serves `count` 10, because a "Who is hiring?" comment runs 1.2–1.3 KB against 0.42–0.47 KB on an ordinary thread, and a full-view comment hit carries its body twice, as `text` and `highlights.text`. `view: "compact"` remains the way to skip body text when requesting large search pages.

### Upstream Failures

Every HTTP-status failure and every unusable 200 body reaches the client as a classified error carrying `data.reason` and `data.recovery.hint`, so a `content[]`-only client gets an actionable next move instead of a plumbing string. The service maps these onto five reasons, each declared in every tool's `errors[]` contract:

| Reason | Fires on | JSON-RPC code |
|:-------|:---------|:--------------|
| `upstream_rejected` | 4xx other than 408 and 429 on the HN API (400, 401, 403, 404, …), and 4xx other than 403, 408, and 429 on Algolia (400, 404, …) — the request was rejected and the same input fails again | `InvalidParams` |
| `upstream_rate_limited` | 429 from either upstream, and 403 from Algolia (which HN Search serves on burst traffic instead of 429). Algolia's 403 is not retried (1 fetch: its underlying code is `Forbidden`, outside `withRetry`'s transient set), and its hint adds the caveat that persisting for several minutes may mean the server's address is blocked. A non-empty `Retry-After` header from either status is trimmed and forwarded as `data.retryAfter`, and the hint names it (`retry after 120 seconds`, or the HTTP-date verbatim) | `RateLimited` |
| `upstream_unavailable` | 408 and 5xx from either upstream. HTTP 408 maps to `Timeout` in the framework, so `withRetry` retries it (4 attempts total: initial request plus 3 retries) before classifying it as `upstream_unavailable` with a request-timeout hint | `ServiceUnavailable` |
| `upstream_html` | HTML error page served with a 200 status | `ServiceUnavailable` |
| `upstream_malformed` | 200 status with a body that is not JSON | `ServiceUnavailable` |

The last two are 200-status failures that would otherwise reach the client as a raw `SyntaxError` from `JSON.parse`, whose message names the token it choked on — upstream body content.

Failures with no HTTP answer carry no such reason. A single fetch that gets none surfaces as the framework's baseline `Timeout` or `ServiceUnavailable`; one whose retries the call's 50-second budget cut fails `retry_deadline_exceeded` (`Timeout`), declared on `hn_get_stories`, `hn_get_user`, and `hn_get_thread`. A stories or user page on which every item failed throws its dominant cause (see `settlePage` under Batch Fetching), which for no answer is `upstream_no_response` (`Timeout`, `data.itemCount`, `data.budgetCut`), declared on those two tools.

The code travels with the reason rather than with the HTTP status. The framework's finer status ladder would split one reason across several codes — HN answers an unknown path with 401, and a 408, 500, or 504 would surface as `Timeout` or `InternalError`, blurring "this server's own fetch timed out" and "this server broke" with an upstream that answered with an error status. The exact status stays on `data.status`.

The HTTP-status wrapper sits *outside* `withRetry`, not inside it: retry eligibility (408, 429, and 5xx retry across 4 attempts total; 403 does not), `Retry-After` honoring, timeouts, and caller aborts all classify against the framework's original error, and only `errorSource: 'FetchHttpError'` throws are rewritten. When a retry deadline cuts a ladder whose last attempt failed on an HTTP status, that status keeps its contract reason (429 as `upstream_rate_limited`, 408 or 5xx as `upstream_unavailable`). The upstream URL and the verbatim response body are dropped from the client-facing message and data, and kept on the `cause` chain for server-side logs. A 429's or Algolia 403's trimmed `Retry-After` is the one cause field copied forward. For 429s, `withRetry` itself waits out a value of up to 30 seconds, so the one that surfaces is either longer (the call failed fast) or the last one seen once retries ran out; for an Algolia 403, the single response's header surfaces immediately.

### URL Normalization

The API occasionally returns empty strings for `url` (e.g., job posts). Normalize `""` to `undefined` so optional URL fields are consistently absent-or-present, never empty.

### Formatting

Each tool provides a `format` function that shapes output for LLM readability:

- `hn_get_stories` — ranked list: `[rank]` (the story's feed position, offset included), title, domain, id/type/score/author/comment count/date, `[link](<url>)`, body text
- `hn_get_thread` — a type-aware heading (the title for story, job, and poll roots; `Comment by <author>`; `Poll option by <author> on poll <id>`; `[deleted]` / `[dead]` markers, both on a root with both flags), a meta line with id/type/`parent:`/`story:"<title>"#<id>` (a comment root's story, with the title escaped inside the quotes; `story:<id>` when the title is absent)/`poll:`/`parts:`/score/author/comment count/`<n> replies`, always shown, `0 replies` included/date, then the root's `[link](<url>)` and, for a comment root, its story's `[story link](<url>)`, each on its own line, a poll's options, then the comment list: a header with author (`unknown` when none is on record), id/`depth:`/`parent:`/reply count/date, and an OP marker, then the quoted body. Comments are not indented, since four leading spaces would make them code; `depth:` and `parent:` carry the nesting
- `hn_get_user` — profile summary (karma, the join month in UTC, total submissions), then a submission list with id, `parent:` / `poll:`, type, score, comment count (when present), `<n> replies` (always shown, `0 replies` included, before date), date, `[link](<url>)`, and body text
- `hn_search_content` — a heading quoting the query (or marking a filter-only search), then per-hit heading (the title + domain for stories, polls, and jobs; the parent story for comment hits; `Story by <author>`, `Job by <author>`, or `Poll by <author>` when the record carries no title; `Poll option by <author>` for a poll option, followed by a line pointing to `hn_get_thread` for its text and poll), a metadata line with id, `type:` when the hit has one, `parent:` when it has one (comment hits), author (`unknown` when the record names none), score, comment count, `<n> replies` (comment hits only, `0 replies` included, before date), and date, ending with `indexed:<timestamp>` when the hit has `indexUpdatedAt`, then `[link](<url>)` and, for a comment, its story's `[story link](<url>)`, each on its own line, body text, and a `> match —` footer carrying the title snippet, matched terms, and `body:` with the matched body fenced below. An untyped hit renders without `type:`, by title or as a comment

Format functions produce `text` content blocks. They must render everything the LLM needs: different clients forward different surfaces, so `content[]` and `structuredContent` have to carry the same data.

Upstream text is interpolated into Markdown, so `format()` encodes it at the render boundary (`src/mcp-server/tools/markdown-escape.ts`), and a CommonMark parse keeps its Markdown and HTML characters as text. `structuredContent` keeps the provider text. Whitespace can differ between the two: a CR or CRLF reads back as LF, a line break in a single-line field as a space, and some parsers drop a space that ends a title. The server `instructions` tell clients how to read it: outside code in `content[]`, a backslash before punctuation or a line break and a numeric reference such as `&#32;` are Markdown encoding, not part of the value.

- **Bodies** — item and comment text, `about`, hit text, and the highlight body. Each is a code fence inside a block quote, the fence one backtick longer than the longest backtick run in the body and at least three, so the body cannot close it. Every line gets `> ` after any indent, and an empty line a bare `>`, so no body line can pass for a comment header, heading, or rule. Nothing inside the fence is escaped or parsed: prose and code keep their characters, and a link reference definition stays text, so a body line `[1]: url` cannot turn a `[1]` elsewhere in the response into a link. A blank line follows each body before any server line, since a quote absorbs the next non-blank line through lazy continuation — `hn_get_thread` separates comments with one.
- **Single-line fields** — titles, usernames, domains, matched terms, title highlights, the query in the search's quoted heading, and `author` in its `criteria` trailer line. Each goes through `escapeInline`, a full CommonMark escape (`escapeMarkdownInline`) after every line break becomes a space, since a heading ends at one; `"` is also escaped where the field sits in `story:"…"`, `Comment on "…"`, or the search's quoted query and author. Only what could parse as markup takes a `\`: `[pdf]` and `a | b` come out `\[pdf\]` and `a \| b`, while `a < b`, `AT&T`, `C#`, and `snake_case` are unchanged. A title highlight keeps its `<em>…</em>` markers as markup. Poll-option text keeps its line breaks as hard breaks, each later line starting after the list item's indent, so none passes for a line the server wrote.
- **Values quoted in a `notice` sentence** — a fragment of the caller's query or a term Algolia parsed from it: the dropped URL prefix, the other spelling, each hyphen's excerpt, each excluded term and the quoted form that searches for it. Each sits in a code span (`codeSpan`), the fence outgrowing the longest backtick run in the value, a space padding each side when a backtick touches either end, and each line break read as a space. A CommonMark parse reads the value back exactly and a caller copies it without unescaping.
- **Links** — every URL goes through the framework's `markdownLink`, as `[link](<url>)` or `[story link](<url>)`.
- **Verbatim** — only IDs, server tokens (`Comment by <author>`, `[deleted]`, `parent:` / `poll:`), item types, and timestamps.
- **Search footer** — `> match — title: … | terms: … | body:`, after an unquoted blank line, which a quoted body never produces, so a body line reading `match — terms: x` cannot pass for the footer. The footer line ends at `body:`, and the matched body follows in a fence of its own that shows its `<em>` markers as text, so no body text precedes a server-authored part.

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `HN_CONCURRENCY_LIMIT` | No | Max concurrent HTTP requests for batch item fetches (integer, 1–50). Default: `10`. |
| `HN_CLAMP_LIMITS` | No | `true` serves a `count`, `submissionCount`, `maxComments`, or `depth` above its per-call cap at the cap; `false` advertises each cap as the input's `maximum` and rejects anything above it (see Per-call Caps). Default: `true`. |

No API keys — both APIs are public. Framework-level config (`MCP_TRANSPORT_TYPE`, `MCP_LOG_LEVEL`, etc.) handled by `mcp-ts-core`.
