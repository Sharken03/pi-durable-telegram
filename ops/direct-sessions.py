"""Print every Claude Code session each direct topic has had, read-only, as JSON for ops/turns-export.py.

Runs on the bot host against durable.sqlite. It replays each topic's tg.settings document revision by revision (ops:
s = set, d = delete, p = splice, a = append) and collects every session id the document held: direct.session,
direct.previous, and the same in pausedDirect.

Usage: python3 ops/direct-sessions.py [path/to/durable.sqlite] > sessions.json
Output: {"topics": [{"conversation", "key", "name", "project", "sessions": [id, ...]}]}, sessions oldest first.
"""
import json
import os
import sqlite3
import sys

DB = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.local/state/pi-durable-telegram/durable.sqlite")
db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)


def apply(value, ops):
    for op in ops:
        if op[0] == "r":
            value = op[1]
            continue
        path, last = op[1][:-1], op[1][-1]
        node = value
        for key in path:
            node = node.setdefault(key, {}) if isinstance(node, dict) else node[key]
        if op[0] == "s":
            node[last] = op[2]
        elif op[0] == "d":
            node.pop(last, None)
        elif op[0] == "p":
            node[last][op[2]:op[2] + op[3]] = op[4]
        elif op[0] == "a":
            node[last] = node.get(last, "") + op[2]
    return value


def states(doc_id):
    """The document's value after each revision, oldest first."""
    value = None
    for kind, content in db.execute(
            "select kind, content from document_revisions where document_id=? order by seq", (doc_id,)):
        value = json.loads(content) if kind == "base" else apply(value, json.loads(content))
        yield value


def both(kind):
    # pi-durable 1.8.0 and later (schema v3) stores the kind as plain text; older files hold it as a JSON string literal.
    return kind, json.dumps(kind)


def latest(kind):
    for doc_id, record in db.execute("select id, record from documents where kind in (?, ?) and retired_at is null",
                                     both(kind)):
        value = None
        for value in states(doc_id):
            pass
        yield json.loads(record), value


def sessions_of(value):
    found = []
    for mode in ("direct", "pausedDirect"):
        direct = (value or {}).get(mode) or {}
        for session in (direct.get("session"), (direct.get("previous") or {}).get("session")):
            if isinstance(session, str) and session:
                found.append(session)
    return found


chats = next(latest("tg.chats"))[1]["chats"]
names = (next(latest("tg.topic-names"), (None, {}))[1] or {}).get("topics", {})
topics = []
for doc_id, record in db.execute("select id, record from documents where kind in (?, ?) and retired_at is null",
                                 both("tg.settings")):
    conversation = json.loads(record)["scope"].get("conversationId")
    seen, last = [], None
    for value in states(doc_id):
        last = value
        for session in sessions_of(value):
            if session not in seen:
                seen.append(session)
    if not seen:
        continue
    key = next((k for k, v in chats.items() if v == conversation), None)
    topics.append({"conversation": conversation, "key": key, "name": (names.get(key) or {}).get("name"),
                   "project": (last or {}).get("project"), "sessions": seen})
print(json.dumps({"topics": topics}, ensure_ascii=False, indent=1))
