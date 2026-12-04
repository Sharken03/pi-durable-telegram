"""Build one turns-import file per direct topic from its Claude Code transcripts on the phone.

Input: the JSON of ops/direct-sessions.py. For each session it reads every copy of `<session>.jsonl` under
~/.claude*/projects (an account switch leaves one copy per account) and joins them by message uuid. A turn is a user
message and the last text the assistant wrote before the next user message; its tool calls become short lines as the
phone shows them (`Read: src/a.ts`). Blocks the bot put in front of a message (reset, carry, notebook, fallback) are
cut away. A background job's notification starts a turn of its own. Turns that ended at or after `--before` are left
out: the bot keeps those itself since the version that writes tg.turn entries.

Usage: python3 ops/turns-export.py sessions.json --before 2026-12-04T12:00:00Z [--out DIR]
Writes DIR/<conversation>.json: {"conversation", "turns": [{at, q, a, model, session, context?, tools?}]}.
Copy them to <dataDir>/turns-import/ on the bot host; the bot reads them at its next start.
"""
import glob
import json
import os
import sys
from datetime import datetime

BLOCKS = [
    ("[No Claude account has room now,", "[End of the topic so far. The user's message:]"),
    ("[While no Claude account had room,", "[End of those turns. The user's message:]"),
    ("[The bot's notebook for this topic:", "[End of the notebook. The user's message:]"),
    ("[New Claude Code session.", "[The user's new message:]"),
    ("[New session for this topic.", "[End of the seed. The user's message:]"),
    ("[While direct mode was off, the user talked with the bot's own model in this topic:]",
     "[The user now writes to you again:]"),
]
SKIP = ("<command-", "<local-command", "<system-reminder", "Caveat:",
        "This session is being continued from a previous conversation")
BACKGROUND = "<task-notification"
BACKGROUND_TASK = "[A background job ended]"
HIDDEN = {"toolsearch", "todowrite", "exitplanmode"}
NOTE_CHARS = 80


def own_words(text):
    rest = text.strip()
    for start, end in BLOCKS:
        if rest.startswith(start) and end in rest:
            rest = rest.split(end, 1)[1].strip()
    return rest


def ms(stamp):
    return int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part.get("text") or "" for part in content
                         if isinstance(part, dict) and part.get("type") == "text").strip()
    return ""


def tool_line(part, cwd):
    """One tool call as the phone's progress line: `<name>: <target>`, at most NOTE_CHARS."""
    args = part.get("input") if isinstance(part.get("input"), dict) else {}
    name = part.get("name") or "tool"
    target = ""
    for key in ("file_path", "path", "command", "pattern", "url"):
        if args.get(key):
            target = str(args[key])
            if key in ("path", "file_path") and cwd and target.startswith(cwd.rstrip("/") + "/"):
                target = target[len(cwd.rstrip("/")) + 1:]
            break
    line = " ".join(f"{name}: {target}".split()) if target else f"{name}:"
    return line if len(line) <= NOTE_CHARS else line[:NOTE_CHARS - 1] + "…"


def messages(session):
    """The session's main-thread messages from every copy, by uuid, in time order."""
    found = {}
    for path in glob.glob(os.path.expanduser(f"~/.claude*/projects/*/{session}.jsonl")):
        with open(path) as f:
            for line in f:
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get("type") in ("user", "assistant") and not m.get("isSidechain") and m.get("uuid"):
                    found.setdefault(m["uuid"], m)
    return sorted(found.values(), key=lambda m: m.get("timestamp") or "")


def context_of(usage):
    if not isinstance(usage, dict):
        return None
    keys = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
    numbers = [usage.get(key) for key in keys if isinstance(usage.get(key), (int, float))]
    return int(sum(numbers)) if numbers else None


def turns_of(session):
    turns, turn = [], None

    def close():
        if turn is not None and turn["a"]:
            turns.append(turn)

    for m in messages(session):
        content = (m.get("message") or {}).get("content")
        if m["type"] == "user":
            if m.get("isMeta") or m.get("isCompactSummary"):
                continue
            if isinstance(content, list) and any(isinstance(p, dict) and p.get("type") == "tool_result" for p in content):
                continue
            text = text_of(content).strip()
            if not text or text.startswith(SKIP):
                continue
            close()
            q = BACKGROUND_TASK if text.startswith(BACKGROUND) else own_words(text)
            turn = {"at": ms(m["timestamp"]), "q": q, "a": "", "model": "", "session": session, "tools": []}
        elif turn is not None:
            message = m.get("message") or {}
            for part in message.get("content") if isinstance(message.get("content"), list) else []:
                if isinstance(part, dict) and part.get("type") == "tool_use":
                    if (part.get("name") or "").lower() not in HIDDEN:
                        turn["tools"].append(tool_line(part, m.get("cwd")))
            text = text_of(message.get("content")).strip()
            if text:
                turn["a"], turn["at"] = text, ms(m["timestamp"])
            if message.get("model") and message["model"] != "<synthetic>":
                turn["model"] = message["model"]
            used = context_of(message.get("usage"))
            if used:
                turn["context"] = used
    close()
    for each in turns:
        each["model"] = each["model"] or "claude"
        if not each["tools"]:
            del each["tools"]
    return [each for each in turns if each["q"]]


def main():
    sessions = json.load(open(sys.argv[1]))
    before = ms(sys.argv[sys.argv.index("--before") + 1])
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else "turns-import"
    os.makedirs(out, exist_ok=True)
    for topic in sessions["topics"]:
        turns, seen = [], set()
        for session in topic["sessions"]:
            for each in turns_of(session):
                key = (each["at"], each["q"][:200])
                if each["at"] < before and key not in seen:
                    seen.add(key)
                    turns.append(each)
        if not turns:
            continue
        turns.sort(key=lambda each: each["at"])
        path = os.path.join(out, f"{topic['conversation']}.json")
        with open(path, "w") as f:
            json.dump({"conversation": topic["conversation"], "turns": turns}, f, ensure_ascii=False)
        chars = sum(len(each["q"]) + len(each["a"]) for each in turns)
        name = (topic.get("name") or "")[:36]
        print(f"{topic['conversation']:6d} {name:36s} {len(topic['sessions']):3d} sessions "
              f"{len(turns):5d} turns {chars // 1000:6d}k chars")


if __name__ == "__main__":
    main()
