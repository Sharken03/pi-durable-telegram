# Plan: direct mode (a topic talks straight to Claude Code with Opus)

Status 30/11-2026: F0-F4 built, not deployed. F5 not built. First target: the main topic (thread 343, now named "Barbour Marena …").

## Goal
A topic in direct mode feels like a chat with Claude Code: each message goes to one Claude Code session on the
phone (Opus, the first subscription), and its answer comes back as it is. Flash is not in between. The bot keeps
what it does well: topics, voice to text, files, `/verbose` progress, `/stop`, durable restarts.

Why Claude Code on the phone and not Opus as the bot's own model: Claude Code is Anthropic's own client, so the
subscription covers it; Opus through an API key costs per token (718 model calls a week now); a subscription login
inside pi may break Anthropic's terms (upstream README says so).

## Scope of the first version
- Only topics where the user runs `/direct opus`. First the main topic. No topic is direct by default.
- Other topics keep Flash. `/direct off` gives the topic back to Flash with its old history.

## Steps
F0. Topic names: `telegram_rename_topic` does not rename a topic with a name the user gave or a pinned topic
    (the main topic was renamed to "Barbour Marena …" on 30/11). Small, separate commit.
F1. Setting and command: `ChatSettings.direct = { model: "claude/opus", worker?: id, cwd }`.
    `/direct opus|sonnet|off`; `/status` shows "direct: claude/opus, worker w…, cwd …".
    cwd: the topic's project (set_project), else `~/projekter/chats/telegram-main` (made with make_project_dir).
F2. Routing: in a direct topic a plain message (text, voice as text, caption) does not start a Flash run. A durable
    task (`tg.direct`, like `tg.worker`) sends it to the phone:
    - no worker yet, or it was stopped: `start_agent` with the message as task, model, cwd; keep the id.
    - a worker exists: `send_to_agent` (the phone steers into a running turn, or starts a new turn; a reaped
      process resumes its session with `--resume`).
    Attachments: the bot puts the file on the phone (`put_project_file` to `<cwd>/inbox/<date>/`) and adds the
    path to the message.
F3. Output: the existing worker progress message (at `/verbose on` the newest thoughts and short texts and the latest tool call, at `full` also the tool lines and every thought).
    It is the live view of the turn: a native draft was tried first, but it cannot be read back and most clients
    and topics do not render it, so a direct topic shows the message instead — silent, edited as steps arrive, and
    only with the lines this turn wrote (`turn_events`), never an older turn's. At `/verbose off` and with
    `PI_WORKERS_PROGRESS=off` the message is not sent at all — then only "typing" shows the turn runs.
    When the turn is done, the worker's final answer goes to the chat as a normal bot answer (rich Markdown, long
    answers as answer.md), not as `[worker … done]` input to Flash. Footer: model, seconds.
F4. Control: `/stop` = `worker_interrupt` (session kept); `/new` = `worker_stop` and the next message starts a new
    session; a bot restart keeps the worker id in ChatSettings, and the watch task resumes.
F5. Later, not in the first version: an MCP bridge so Claude Code can use the bot's own tools (send a file to
    Telegram, buttons, reminders, search_chats). Then more topics, a limit on sessions at the same time (e.g. 3),
    and the subscription quota in `/status`.

## Tests
- Integration with the fake home-agent (as in test/integration/workers.test.ts): `/direct opus`, first message
  starts a worker, second message is `send_to_agent`, the answer is posted as it is, no faux model call is made.
- `/stop` and `/new` in a direct topic; a restart in the middle of a turn posts the answer once.
- A file in a direct topic reaches the phone and its path is in the message.
- Typecheck on GitHub (typecheck/direct), then deploy on the user's OK.

## Risks and limits
- The subscription quota is shared with the user's other Claude Code chats.
- The phone must be on and have capacity (load 8-10 on 30/11).
- Opus is slower than Flash on small questions.
- Without F5, Opus in a direct topic cannot send files to Telegram, show buttons or set reminders.

## Decisions (user, 30/11-2026)
- Effort: the phone's default; `/direct opus high` (or `low`) sets it.
- Folder for the main topic without a project: `chats/telegram-main`.
- F0 is built as: automatic naming only before a topic's first answer (the rename call was `automatic: true`).
