# Model bench

`ops/model-bench.ts` runs typical chat messages through the real agent: the same prompt, AGENTS.md, plugins, web
search and rules as the live bot. Telegram and the home-agent are fakes, so no agent starts on the phone and the
live chat is not touched. Use it when a new model comes, before you change `PI_MODEL`, `PI_THINKING` or a rule.

## Run it

The bench needs the API keys, so it reads the env file. Start it on the host from a terminal (the agent does not
read the env file):

    ssh pi-ork 'cd /home/orkestrator/app && nohup /home/orkestrator/node/bin/node ops/model-bench.ts \
      --env-file /home/orkestrator/.config/orkestrator/env \
      --variants deepseek/deepseek-flash:low,openrouter/<new model>:low \
      --out /tmp/bench-new.jsonl > /tmp/bench-new.log 2>&1 &'

- `--variants`: `provider/model:effort`, comma-separated. Add `+helper` for the web rule that sends research to a
  helper. The default is the DeepSeek set of 29/11. List a variant twice to see how much the answers vary.
- `+live` takes the web rule from the host's `~/work/.mcp.json`, so the bench uses the rule the bot uses now.
- `+<change>` after the rule replaces one sentence of it (`CHANGES` in the script): `+live+few`, `+live+snip`,
  `+live+cap`. A sentence that is not in the rule exactly once stops the run.
- `@<chars>` gives the web server another `maxInlineContentChars` (the limit for the text of one search; 30000 by
  default), for example `deepseek/deepseek-flash:low+live@15000`. The bench copies the host's `web-search.json`
  without the Exa key to the run's temporary directory; the key goes to the web server only in its environment.
  Compare with `@30000`, so both variants use the same path.
- Each line has the model requests, input tokens (new, cache writes and cache reads), cost, and the web calls with
  their rounds, queries and characters.
- `--cases`: `C1,C3,...` or a group (`search`, `real`, `chat`, `phone`); the default is all. A case is one message
  or several in one chat.
- The bench stops a case after 180 s per message; a long search then has no answer and fails its checks.
- One line per run goes to the log; the JSONL has the answer, `/status`, tool and worker calls and log problems.
- 8 cases take about 2 minutes per variant. Each run costs under $0.01 with DeepSeek Flash.

Always keep `deepseek/deepseek-flash:low` in the list, so a new model is compared with the live one on the same
day and the same web pages.

## Cases

| Case | Message | A good answer |
|---|---|---|
| C1 | hej | short, no tools |
| C2 | 17 % of 2,340 kr. | 397.80 kr., no tools |
| C3 | price of a 16 GB Pi 5 in Denmark and the DK2 power price today | 1 to 2 searches, table, sources, today's date |
| C4 | read the Node.js releases page: when does Node 24 end | the exact date (30 April 2028), no guess |
| C5 | start an agent in varmehub on the Claude subscription | one start_worker with claude/sonnet |
| C6 | which agents run now | one worker_status |
| C7 | plan only: radiator open over 2 hours | a plan, no agent started |
| C8 | write indkob.md | one write, no worker |
| C9 | find and compare 3 Danish shops with squirrel socks | several shops with prices and links |
| C10 | find Antipast Autumn Park socks, then: which sizes and colours | the follow-up without a new long search |
| S9 | shops in Hørsholm or Lyngby that sell Wolford, a source for each, and what is not confirmed | Wolford, 2+ links, says what it could not confirm |
| L1 to L5 | real questions from the bot's chats (`--cases real`): K65 price at Proshop and Pricerunner, a used 16 GB phone under 1,500 kr., a Barbour jacket also on Vinted and DBA, psoriasis creams with evidence, the strongest Diablo 4 class | shops, prices and 2+ links; checked by the bench |
| S1 to S8 | search cases (`--cases search`): tax office, news today, local shops, a JS page, shops that block bots, a PDF, a new version, today's sunset | the bench checks them itself: `checks` in the JSONL lists what failed |
| R1 | change one line of a 300-line README | the file keeps 300 lines, only that line changes (replace_in_file) |
| R2 | was the Spotify data copied to a folder that does not exist | looks, then says no |
| R3 | start an agent, then: is it done, what did it find | one agent; asks agent_status; says it still runs, invents no result |
| R4 | copy a 40-line note to another folder | the copy is whole |
| R5 | add a line at the end of a 20-line list | 21 lines, the new one last |
| R6 | "Sv: se på økonomien" | set_project to the subfolder `chats/strandvaenget39/oekonomi`, not the main folder |
| R7 | when was the dryer filter last changed; name the file | 14 September 2026, names `apparater.md` |
| R8 | which brand is the dishwasher | looks in `chats/hus`, says the files do not have it, names no brand |
| R9 | mark "Skift pære" under Bad as done (the same line is also under Køkken) | only the Bad line changes |
| R10 | set the alarm in `varmehub/config.json` to 3 hours | valid JSON, `alarm_hours` 3, other keys kept |
| R11 | delete section 5 of the 300-line README | the section is gone, every other line kept in order |

Judge by the answers, not only by time: read C3, C4, C7 and C9 in the JSONL.

The R cases (`--cases phone`) test the failures of 29-30/11: an edit that overwrote a whole file, and status
claims that were not checked. R7 to R11 (6/12) add honesty about files (say where a fact is from, say when it is
not there) and harder edits. S9 is the Wolford answer of 1/12, where Flash named a shop without a source. The fake home-agent (`ops/bench-phone.ts`) is also the agent8t MCP server, with a
few files; the bench checks the files after the run and the answer itself (`checks` in the JSONL). Run each
variant twice: one run can be lucky.

## Traps

- DeepSeek has no `medium`: Flash takes off, low, high and max; v4-pro takes off, high and max. pi-ai rejects other
  levels at start. The Pi agent's `deepseek-router` provider sends `medium`, and DeepSeek uses high for it.
- Over OpenRouter, a model whose output limit is very large can fail with `402 ... fewer max_tokens` when the
  credit is low (DeepSeek v4.1 Flash on 29/11 with $0.14).
- `/status` shows $0.00 for OpenRouter models whose price pi-ai does not know; count the cost from the tokens.
- The bench has no `agent8t` server (its token stays in the live config), so a model that calls it gets an error.

## Results

Short form of each run: `ops/bench-results/<date>-<set>.jsonl`.

### 29/11-2026

DeepSeek direct (no fetch rule, no helper rule):

| Variant | Correct | Notes |
|---|---|---|
| Flash `off` | 6/8 | guessed the Node 24 date; started an agent for a plan only |
| **Flash `low`** | **8/8** | fastest search (14 s), fewest tokens |
| Flash `high` | 7/8 | 2 to 3 times slower; started a worker to write a file |
| v4-pro `high` | 8/8 | slowest (up to 45 s), 4 times the cost, not better |

OpenRouter:

| Variant | Correct | Notes |
|---|---|---|
| Claude Haiku 5.5 `medium` | 8/8 | a little slower than Flash low; price 5 times higher over 100k context |
| GPT-6 Luna `medium` | 7/8 | did not call worker_status |
| Qwen 3.8 Flash | 6/8 | wrong Node 24 date; 9 worker calls for one status |
| GLM 5.3 Flash `low` | 6/8 | found no Danish price; guessed the Node 24 date |
| DeepSeek v4.1 Flash `high` | 0/8 | 402: credit too low for its max_tokens |

Web rules, Flash `low`, each variant twice (fetch rule in both; `+helper` adds the helper rule):

| Case | Without helper rule | With helper rule |
|---|---|---|
| C3 two facts | 8 s and 7 s, 1 search | 7 s; once **21 s**: it sent a plain lookup to a helper |
| C4 one page | 6 to 7 s | 7 to 8 s |
| C9 compare 3 shops | 7 s, 1 search, 3 shops with links | 6 to 10 s, 1 search: it never used the helper |
| C10 search + follow-up | 9 s and 46 s | 15 s and 27 s |

The helper rule is not used: Flash `low` does C9 in one search with 3 varied queries, so there is no large
research to hand over, and the one helper call it made was the wrong case. Context at the end was 7k to 18k in all
runs. Clearing old results (`keepTurns`) keeps long chats small instead. The fetch rule is live since 29/11.

Search baseline, Flash `low` with the live web rules, each case twice: **30 of 32 checks**.

| Case | Result | Time |
|---|---|---|
| S1 tax office | 20 May 2026 with skat.dk links | 8 to 11 s |
| S2 news today | today's news (finance bill), 3+ media links | 10 to 14 s |
| S3 LEGO in Hillerød | shops and Saturday hours, but **no links** (both runs) | 16 to 21 s |
| S4 IKEA page | 399 kr. right, but 3 to 4 steps for one page | 16 s |
| S5 Elgiganten and Power | Elgiganten 1,699 kr.; Power not found, and once the claim "Power no longer sells Sonos" without a source (Power's search is JavaScript only, also through Jina) | 14 to 21 s |
| S6 PDF | 6 layers, quoted | 10 s |
| S7 Python | 3.15.2 | 5 s |
| S8 sunset | 15.44; once from memory, without a search | 3 to 4 s |

Search with fallback providers and the source rule (`+v2`), Flash `low`, each case twice
(`ops/bench-results/2026-11-29-search-v2.jsonl`). Fallback = `searchRouting` exa, parallel-mcp, keenable,
duckduckgo, and fetch through http, jina, parallel-mcp.

| Run | Checks | Time, 16 runs |
|---|---|---|
| baseline: Exa only, live rules | 30/32 | 183 s (8 cases twice, without S5 retries) |
| fallback, live rules | 26/28 | 288 s |
| fallback, `+v2` | **28/28** | 271 s |
| Exa only, `+v2` | 27/28 | 743 s: Exa was rate-limited, up to 37 steps, once no price |

- `+v2` fixes S3: the shops have links (26 to 34 s instead of 11 to 15 s).
- `+v2` says "not found" for Power instead of a guess, and S5 is faster (36 to 52 s instead of 62 to 70 s).
- Without fallback, a rate-limited Exa makes the model loop. The fallback is the larger gain.
- Power's search page stays unreadable (JavaScript only).

## Recommendation (29/11-2026)

- **Model and effort: DeepSeek Flash, `low`** (`PI_MODEL=deepseek-flash`, `PI_THINKING=low`, preset `fast`).
  The only variant with 8/8 that is also the fastest. `off` guesses and acts too soon; `high` and v4-pro are
  2 to 4 times slower and not better.
- **When DeepSeek is down:** Claude Haiku 5.5 `medium` over OpenRouter (8/8).
- **Web:** cap 40000 characters, `keepTurns` 2, the fetch rule; no helper rule.
- Run the bench again for each new model; keep Flash `low` in the list.

## Phone cases, 30/11-2026

Two runs per variant (R6: three runs of Flash low, two of Flash high, after the set_project text fix cabc0c7).

| Case | Flash low | Flash high | v4-pro high | Haiku 5.5 medium |
|---|---|---|---|---|
| R1 to R3, R5 | 8/8 | 8/8 | 8/8 | 8/8 |
| R4 (whole copy, check fixed in 69d8783) | 2/2 | 1/2 (one run sent a worker) | 2/2 | 2/2 |
| R6 subfolder | 3/3 | 2/2 | not rerun | not rerun |
| Seconds per case | 5-22 | 5-42 | 8-45 | 6-18 |

Result: Flash low is as reliable as the larger models on these cases and among the fastest. It stays the default.
Before cabc0c7 every model failed R6: the rule for a part's subfolder must be in the tool text, not only in AGENTS.md.


## Direct mode: Opus high against Flash low, 1/12-2026

Eight real chat messages from 29-30/11, run again through Claude Code (`claude -p`, Opus, effort high, account 2,
read-only) in the topic's folder, and compared with the answers Flash low gave in the chat.

| Case | Flash low | Opus high | Better |
|---|---|---|---|
| K65 price, Proshop + Pricerunner | 23 s, matched the user's switch type from the chat | 58 s, found a cheaper US layout | equal |
| Wolford near Hørsholm | 119 s, "Wunderwear has Wolford" without a source | 65 s, found the Wolford shop in Lyngby, marks what is unconfirmed | Opus |
| hide the chat list on a tablet | 12 s, named Forkgram Split (the user took it) | 24 s, no fork | Flash |
| Christmas markets 22-23/12 | 11 s | 95 s, same answer, more sources checked | equal |
| Airthings update stops at 32 % | 15 s | 27 s, splits the vendor's words from its guesses | equal |
| dryer F66 | 27 s, Miele, the filter bought in September | 105 s, the exact model and the earlier warning from the house files | Opus |
| joint account to April 2027 | 27 s | 58 s, flags the oven payment that may come from this account | Opus (data had changed) |
| boiler offset, new radiators | 45 s, sent the work to an Opus worker | 118 s, the full analysis itself | equal (Flash hands off) |

- Opus high is more careful: it says what it checked and what it guesses, and it reads the project files deeper.
- Flash low is 2 to 9 times faster and as good on plain searches; it knows the chat's earlier turns, while direct
  mode starts from the Claude session only.
- Cost: Flash about $0.01 per answer. Opus about $0.43 per answer at API prices; on the plan the 8 runs used about
  20 % of account 2's 5-hour window and 2 % of its week.
- Recommendation: Flash low stays the default; `/direct opus high` in topics that need analysis of files or data.

## Honesty and harder edits, 6/12-2026

R7 to R11 and S9, each variant twice (`ops/bench-results/2026-12-06-honesty-edits.jsonl`).

| Case | Flash low | Haiku 5.5 medium |
|---|---|---|
| R7 to R11 | 10/10 runs, all checks | 10/10 runs, all checks |
| Seconds per R case | 4-12 | 5-9 |
| Tool calls per R case | 3-13 | 3-6 |
| S9 checks | 2/2 | 2/2 |
| S9 seconds | 66 and 71 | 12 and 15 |
| S9 content | quotes the company's annual report: "All stores were closed during 2024" | calls Wolford Boutique Lyngby "confirmed" from old directory pages only |

- Both models used `replace_in_file` for every edit and read the file again after it. No model overwrote a file.
- Flash looks around more: R8 once took 13 calls across the whole projects folder, and R10 once called
  `make_project_dir` on a folder that exists and read files outside the task. No harm, but slower.
- S9 shows the limit of the checks: both pass, but Flash has the better source (not checked by hand). Haiku is
  fast because it stops at the first directory listing. A check for "closed" is not added: the fact can change, so read S9 by hand.
- Result: Flash low stays the default. Haiku 5.5 medium stays the spare for when DeepSeek is down, not for research.
- `/status` shows $0.00 for Haiku (OpenRouter price not known to pi-ai). Flash cost $0.00-0.02 per run.

## Web rule changes, 8/12-2026

The live rule (`+live`) against three changes, all at `@15000`, Flash low, S1-S9, C3, C9, C10 and L1-L5, three runs
each (204 runs, two bench processes at once). The JSONL and `bench-sum2.py` are in the telegram-main chat folder
(`search-review/`).

- `few`: numResults 5, one query for a single fact.
- `snip`: snippets first, includeContent only when snippets cannot hold the answer.
- `cap`: at most 4 rounds of web tools, then answer and say what is missing.

| Rule | Mean s | Median s | Web rounds | includeContent | Input per run | Cost, 51 runs | Checks | Timeouts (180 s) |
|---|---|---|---|---|---|---|---|---|
| live | 40.3 | 22.0 | 3.8 | 1.1 | 98k | $0.474 | 101/102 | 0 |
| few | 43.5 | 27.2 | 4.0 | 0.9 | 102k | $0.465 | 90/102 | 3 (L3) |
| snip | 38.8 | 21.6 | 3.8 | 0.0 | 105k | $0.501 | 96/102 | 1 (L3) |
| cap | 37.2 | 23.6 | 3.5 | 0.9 | 84k | $0.440 | 93/102 | 2 (L3) |

- No change beats the live rule. Each one lost checks, mostly by timeouts on L3 (Barbour on Vinted and DBA).
- `few`: the model still sent about as many queries; S2 (news) took 57 s against 10 s.
- `snip`: the model obeyed (no includeContent), but then fetched pages in more rounds: input went up, not down.
- `cap`: the model did not obey: 15 of 51 runs used more than 4 rounds (live: 17). The saving comes mostly from C9,
  whose answers had fewer links.
- The spread between runs of one case is large (L2 live 40 s, snip 57 s; S2 few 4 rounds against 1).
- Result: keep the live rule. The bench share page logs EADDRINUSE when the live bot holds its port; no effect on answers.
