#!/usr/bin/env node
/**
 * @fileoverview hn-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getStories } from '@/mcp-server/tools/definitions/get-stories.tool.js';
import { getThread } from '@/mcp-server/tools/definitions/get-thread.tool.js';
import { getUser } from '@/mcp-server/tools/definitions/get-user.tool.js';
import { searchHn } from '@/mcp-server/tools/definitions/search-content.tool.js';
import { initHnService } from '@/services/hn/hn-service.js';

await createApp({
  name: 'hn-mcp-server',
  title: 'hn-mcp-server',
  tools: [getStories, getThread, getUser, searchHn],
  instructions:
    'Use the hn_* tools to access Hacker News via the Firebase API and Algolia search: ranked feeds; search by keyword, by type/author/story/parent/date/score/comment-count filters alone, or both; user profiles; and items with their comment trees. Items are addressed by integer ID, reused across tools and item types (story, comment, job, poll, pollopt); passing a comment id to hn_get_thread drills into that subtree. Usernames are case-sensitive; HN sparsely populates fields, so treat absent values as unknown. Outside code in content[], a backslash before punctuation or a line break and a numeric reference such as &#32; are Markdown encoding, not part of the value; structuredContent carries every string as written.',
  landing: { requireAuth: false },
  sessionMode: 'stateless',
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup() {
    initHnService();
  },
});
