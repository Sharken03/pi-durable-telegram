# Configuration

Configuration comes from the environment, optionally loaded from a file with `--env-file <path>` (real environment
variables win over the file). Invalid values stop the daemon at start with one line per problem.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | | Bot token from @BotFather |
| `TELEGRAM_ALLOWED_USER_IDS` | yes | | Comma-separated Telegram user ids allowed to use the bot |
| `PI_PROVIDER` | no | pi's default, else `anthropic` | pi-ai provider id |
| `PI_MODEL` | no | pi's default, else `claude-opus-5-5` | Model id of the provider |
| `PI_THINKING` | no | pi's default, else `high` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; checked against the model |
| `PI_MODEL_CHOICES` | no | `PI_MODEL` only | Comma-separated `provider/model` models the `/model` panel offers. A model of a provider without a key is left out (a warning in the log) |
| `PI_PRESETS` | no | none | Comma-separated `name=provider/model:level`. Each preset is a command (`/fast`) and a panel button; names are `a-z`, `0-9` and `_`, at most 32. A level the model does not support becomes the nearest lower one |
| `PI_WORKDIR` | no | current directory | The agent's working directory |
| `PI_DATA_DIR` | no | `$XDG_STATE_HOME/pi-durable-telegram` or `~/.local/state/pi-durable-telegram` | SQLite storage and lock |
| `PI_AUTH_FILE` | no | pi's `~/.pi/agent/auth.json` (or `$PI_CODING_AGENT_DIR/auth.json`) | Credentials file, shared with pi under pi's own lock. A `<PI_DATA_DIR>/auth.json` from an older version is used while pi has none |
| `PI_INSTRUCTIONS` | no | `<PI_WORKDIR>/AGENTS.md` | Project instructions added to the system prompt; re-read when the file changes |
| `PI_CONTEXT_CAP` | no | model window | Compact the context once it grows past this many tokens (in the background from three quarters of it) |
| `PI_VISION_MODEL` | no | `deepseek/deepseek-flash` | `provider/model` that describes images and scanned PDF pages for a main model without image input, or `off`. Its cost counts in `/status`; another provider needs its own `login` |
| `DEEPGRAM_API_KEY` | no | | Enables voice transcription |
| `DEEPGRAM_MODEL` | no | `nova-3` | Deepgram model; `nova-2` keeps words that nova-3 masks |
| `OPENAI_STT_API_KEY` | no | | OpenAI transcription first, Deepgram (when set) as the fallback |
| `OPENAI_STT_API_KEY_FILE` | no | | A file that holds that key, read at start (the variable wins) |
| `OPENAI_STT_MODEL` | no | `gpt-transcribe` | OpenAI transcription model |
| `PI_STT_LANGUAGE` | no | detect | Language hint for OpenAI transcription, such as `ru` |
| `PI_HISTORY_OWNER` | no | `owner` | Name the history plugin shows for your own messages |
| `PI_APPROVAL_TIMEOUT_MINUTES` | no | `60` | How long `ask_approval` waits for a tap before it answers `expired` |
| `TELEGRAM_API_ROOT` | no | `https://api.telegram.org` | Bot API server (for a local Bot API server) |
| `TELEGRAM_RICH` | no | `auto` | `auto`: answers are rich messages (tables, task lists, folds, buttons) streamed as native drafts (see `TELEGRAM_DRAFTS`); `never`: Telegram HTML messages streamed by editing one message |
| `TELEGRAM_DRAFTS` | no | `on` | `on`: rich answers and direct turns stream as native drafts; `off`: they stream by editing one message in the topic. The Telegram app shows a draft's busy button in every topic of the chat in place of the send button, so `off` keeps the other topics usable |
| `PHONE_VAULT` | no | `off` | `on`: a direct topic's messages go through the phone's secret vault (`vault_prepare`) before the bot stores or sends them, and `/secret` in a direct topic runs on the phone (`vault_command`). The phone's home-agent must have both tools in the bot's profile. A message the vault cannot check stays back. `off`: direct topics are not cleaned |
| `TELEGRAM_TYPING` | no | `on` | `on`: the bot shows "typing" while it works; `off`: no indicator at all (the worker progress message already shows a turn runs, and a long turn keeps the indicator up the whole time) |
| `TELEGRAM_TOPIC_NAMES` | no | `auto` | `auto`: the agent gives new topics with implicit Telegram titles a short task name; `manual`: rename only when asked. Explicit names and unknown titles of older topics are kept |
| `SHARE_PAGES_URL` | no | none | Public https address of the bot's own pages of shared answers (`/share`, ✍️), such as `https://share.example.duckdns.org`. The bot serves them on `127.0.0.1:SHARE_PAGES_PORT`, and a reverse proxy forwards the address there (see `ops/share.caddy`). A page keeps the answer's tables and is public to anyone with its link. Unset: shared answers go to Telegraph, with tables as cards |
| `SHARE_PAGES_PORT` | no | `18960` | Loopback port of the share pages server |
| `PI_LOG_LEVEL` | no | `info` | `debug`, `info`, `warn` or `error` |
| `PI_PLUGINS` | no | none | Comma-separated plugins to load: `search`, `mcp`, `skills`, `helpers`, `reminders`, `history`, `approval`, `ste`, a path (absolute, `~` or relative to `PI_WORKDIR`) or an npm package installed in `<PI_DATA_DIR>/plugins`; see [plugins](plugins.md) |
| `PI_SEARCH_PROVIDER` | no | first key found | `search` plugin: `tavily`, `exa`, `brave` or `parallel` |
| `TAVILY_API_KEY` | no | | `search` plugin: Tavily key |
| `EXA_API_KEY` | no | | `search` plugin: Exa key |
| `BRAVE_API_KEY` | no | | `search` plugin: Brave Search API key |
| `PARALLEL_API_KEY` | no | | `search` plugin: Parallel key |
| `PI_MCP_CONFIG` | no | `<PI_WORKDIR>/.mcp.json` | `mcp` plugin: the MCP servers file (absolute, `~` or relative to `PI_WORKDIR`) |
| `PI_MCP_TIMEOUT` | no | `30` | `mcp` plugin: seconds each server has to start and list its tools (keep under 60) |
| `PI_MCP_MAX_CHARS` | no | `40000` | `mcp` plugin: the most text one tool result can have; a server's `maxOutputChars` wins |
| `PI_MCP_KEEP_TURNS` | no | `2` | `mcp` plugin: recent user turns whose large results the model sees whole; older ones are cleared per request; `0` never clears; a server's `keepTurns` wins |
| `PI_WORKERS_URL` | no | `http://127.0.0.1:18901/mcp` | `workers` plugin: the phone's home-agent MCP endpoint |
| `PI_WORKERS_POLL_MS` | no | `15000` | `workers` plugin: how often a watcher asks the phone for a worker's state and progress |
| `PI_WORKERS_PROGRESS` | no | `on` | `workers` plugin: `off` shows no progress message, only the result when a turn is done |
| `PI_SKILLS_DIRS` | no | | `skills` plugin: more comma-separated skill folders, after `<PI_WORKDIR>/skills` and pi's `~/.pi/agent/skills` |
| `PI_HELPER_MODEL` | no | the main model | `helpers` plugin: `provider/model` helpers run on; another provider needs its own `login` |
| `PI_HELPER_THINKING` | no | the main level; `off` with `PI_HELPER_MODEL` | `helpers` plugin: thinking level of helpers |
| `PI_HELPERS_MAX` | no | `4` | `helpers` plugin: helper calls running at once per chat |
| `PI_APPROVAL_TIMEOUT_MINUTES` | no | `60` | `approval` plugin: minutes an `ask_approval` question waits before it reports `expired` |
| `PI_TIMEZONE` | no | the server's zone | `reminders` plugin: IANA time zone (`Europe/Berlin`) for reminder times and the date in the prompt |

Example `~/.config/pi-durable-telegram/env`:

```sh
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_ALLOWED_USER_IDS=111111111
PI_WORKDIR=/home/me/projects
DEEPGRAM_API_KEY=...
PI_PLUGINS=search,skills
TAVILY_API_KEY=...
```

---

Back to the [README](../README.md).
