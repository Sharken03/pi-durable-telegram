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

## Options for later
1. **Research in a helper.** The `helper` tool runs a child agent with the same tools and returns only its final
   answer. A rule can send large research (several search rounds, compare, find shops) to a helper, and keep
   short searches and follow-up questions in the main chat. Cost: 2 to 4 s more per research task; a follow-up
   question about a page needs a new search, because the main chat has only the summary.
2. **Snippets first.** `includeContent: false`, then `get_search_content` with `findText` for the best 1 to 2 pages.
   Fewer tokens, more rounds. The rule now asks for `includeContent: true` to save rounds.
3. **One round for several pages.** `fetch_content` with several URLs returns only a list; the model then calls
   `get_search_content`, and on 29/11 it split those calls over 2 to 3 rounds. One more line in the `web`
   instructions can ask for all of them in one round.
4. **Filter before the model** (Anthropic web search with dynamic filtering). Needs the Claude API; not for
   DeepSeek.

## Rejected
- Cap of 20000 characters: loses whole queries and the `responseId`.
