# Plan: web search without a full context window

Status 29/11-2026. The bot searches with pi-web-access over MCP (server `web`), like the Pi agent.

## Goal
Keep full search results for the model, and keep the conversation small enough that it is not compacted after
a few searches.

## Decisions
- **Cap stays at 40000 characters** (`maxOutputChars`). Real results were 16600 to 31000 characters, so nothing is
  cut. A result holds 2 to 4 queries in a row, each with page text, then its list of links, and `responseId` at the
  end. A cap of 20000 cut whole queries and the `responseId` in 2 of 3 tested results.
- **Old results are cleared per request** (built 29/11, `src/plugins/mcp-clear.ts`, `keepTurns`, default 2). The
  stored history keeps them whole. The boundary moves in steps of 4 user turns, so the prompt cache still hits.
  On the conversation of 29/11 morning (7 user turns after compaction) the request fell from 232000 to 122000
  characters.
- **Model:** DeepSeek Flash, effort `low` (bench 29/11, `ops/model-bench.ts`). Spare: Claude Haiku 5.5 `medium`
  over OpenRouter (8/8 cases), but over 100k context its price is 5 times higher.

- **Fallback search providers** (live 29/11, `~/.pi/agent/web-search.json`): `searchRouting` exa, parallel-mcp,
  keenable, duckduckgo; fetch through http, jina, parallel-mcp. Exa's free MCP limit gave 429 in the live chat.
- **Source rule** (live 29/11 in the `web` instructions, `SOURCE_RULE` in `ops/model-bench.ts`): links for every
  fact, "not found" instead of a guess, a search for facts about today, Danish queries. Bench: 28/28 checks.

- **Browser fetch on the phone** (live 29/11): home-agent `fetch_rendered_page` (b39654f) runs `ops/cf-fetch`; the
  `web` instructions tell the model to use `mcp__agent8t__fetch_rendered_page` after a 403, bot check, cookie wall
  or empty page. Proshop 4-5 s, Pricerunner 8 s, Power 10 s.

## Options for later
1. **Research in a helper** (tested 29/11, not used). A rule sent large research to `helper`. Flash `low` did the
   compare case in one search and never used the helper; it used it once for a plain lookup (21 s instead of 7 s).
   See docs/model-bench.md. Try it again only if a model does long research in many rounds.
2. **Snippets first.** `includeContent: false`, then `get_search_content` with `findText` for the best 1 to 2 pages.
   Fewer tokens, more rounds. The rule now asks for `includeContent: true` to save rounds.
3. **One round for several pages** (live 29/11 in the `web` instructions): after `fetch_content` with several
   URLs, call `get_search_content` for all pages in one turn.
4. **Filter before the model** (Anthropic web search with dynamic filtering). Needs the Claude API; not for
   DeepSeek.

## Rejected
- Cap of 20000 characters: loses whole queries and the `responseId`.
- Helper rule for research: not used by Flash `low`, and slower when it was.
