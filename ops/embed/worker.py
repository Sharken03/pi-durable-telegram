#!/usr/bin/env python3
"""Local meaning search for the bot's history: a resident multilingual-e5-small worker.

Usage: worker.py <model dir> <data dir>
The model dir comes from ops/embed/prepare.py. The data dir is the bot's (PI_DATA_DIR), with durable.sqlite.

Two jobs in one process, so the model is in RAM once:
- A Unix socket <data dir>/embed.sock answers one JSON line {"text": "..."} with {"v": "<base64 float32 x 384>"}:
  the query vector ("query: " + text). Each connection runs in its own thread, so a query does not wait for a turn.
- An indexer reads direct turns (kind tg.turn, not source bot) from durable.sqlite, read-only, and writes one vector
  per turn to <data dir>/history-vec.sqlite: the mean of the turn vector ("passage: User: q\\nAnswer: a", cut at 512
  tokens) and the message vector ("query: " + q), not normalised again. The search scores a turn by the dot product
  with the query vector, so this equals the mean of the two cosines.

The vectors of another MODEL_ID (other model files or text rules) are deleted at start and made again.
The process stops itself above EMBED_MAX_RSS_MB (the user service has no memory cgroup); systemd starts it again.
Settings: EMBED_THREADS (2), EMBED_MAX_RSS_MB (320), EMBED_POLL_S (20).
"""
import base64
import hashlib
import json
import os
import socketserver
import sqlite3
import sys
import threading
import time

import numpy as np
import onnxruntime as ort
import sentencepiece as spm

# Change when the text of a turn or the vector rule changes: every vector is made again.
TEXT_VERSION = 1
DIM = 384
MAX_TOKENS = 512
TURN_CHARS = 8000
MESSAGE_CHARS = 2000


def log(*parts):
    print(time.strftime("%H:%M:%S"), *parts, flush=True)


def rss_mb():
    with open("/proc/self/status") as f:
        for line in f:
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    return 0


class Model:
    """The split e5-small: a trimmed sentencepiece, the ONNX graph without its word table, and the table as a memmap."""

    def __init__(self, model_dir, threads):
        # the id covers every file: the small ones whole, the table by its size, first and last MiB
        digest = hashlib.sha1()
        for name in ["spm.model", "idmap.npy", "rowmap.npy", "model.onnx", "emb.u8"]:
            path = os.path.join(model_dir, name)
            size = os.path.getsize(path)
            digest.update(f"{name}:{size}".encode())
            with open(path, "rb") as f:
                if name != "emb.u8":
                    digest.update(f.read())
                    continue
                digest.update(f.read(1 << 20))
                f.seek(max(0, size - (1 << 20)))
                digest.update(f.read())
        self.id = f"e5s.{TEXT_VERSION}.{digest.hexdigest()[:12]}"
        self.sp = spm.SentencePieceProcessor(model_file=os.path.join(model_dir, "spm.model"))
        self.idmap = np.load(os.path.join(model_dir, "idmap.npy"))
        self.rowmap = np.load(os.path.join(model_dir, "rowmap.npy"))
        self.table = np.memmap(os.path.join(model_dir, "emb.u8"), dtype=np.uint8, mode="r").reshape(-1, DIM)
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts.enable_cpu_mem_arena = False
        opts.enable_mem_pattern = False
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        saved = os.path.join(model_dir, "model.opt.onnx")
        if os.path.exists(saved):
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
            path = saved
        else:  # the first start optimises the graph once and saves it for the next starts
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            opts.optimized_model_filepath = saved
            path = os.path.join(model_dir, "model.onnx")
        self.session = ort.InferenceSession(path, opts, providers=["CPUExecutionProvider"])
        # prepare.py adds the looked-up table rows as the one input beyond the tokenizer's three
        named = {"input_ids", "attention_mask", "token_type_ids"}
        self.rows_input = next(i.name for i in self.session.get_inputs() if i.name not in named)

    def ids(self, text):
        """XLM-R ids: <s>, the pieces with the fairseq offset (+1, unknown = 3), </s>; the end is kept on a cut."""
        pieces = self.idmap[self.sp.encode(text)] if text else []
        i = [0] + [int(p) + 1 if p else 3 for p in pieces] + [2]
        return i if len(i) <= MAX_TOKENS else i[: MAX_TOKENS - 1] + i[-1:]

    def embed(self, text):
        x = np.array([self.ids(text)], np.int64)
        rows = np.asarray(self.table[self.rowmap[x]])
        h = self.session.run(
            None,
            {"input_ids": x, "attention_mask": np.ones_like(x), "token_type_ids": np.zeros_like(x), self.rows_input: rows},
        )[0][0]
        v = h.mean(0)
        return (v / np.linalg.norm(v)).astype(np.float32)

    def query(self, text):
        return self.embed("query: " + text)

    def turn(self, q, a):
        whole = self.embed("passage: " + f"User: {q}\nAnswer: {a}"[:TURN_CHARS])
        message = self.query(q[:MESSAGE_CHARS]) if q.strip() else whole
        return ((whole + message) / 2).astype(np.float32)


def open_vectors(path, model_id):
    db = sqlite3.connect(path, timeout=10, check_same_thread=False)
    db.executescript(
        """pragma journal_mode = wal; pragma synchronous = normal;
        create table if not exists meta(key text primary key, value text not null);
        create table if not exists vec(entry_id integer primary key, conversation_id integer not null,
            ts integer not null, v blob not null);"""
    )
    row = db.execute("select value from meta where key = 'model'").fetchone()
    if row is None or row[0] != model_id:
        with db:
            db.execute("delete from vec")
            db.execute("insert or replace into meta(key, value) values ('model', ?)", (model_id,))
            db.execute("insert or replace into meta(key, value) values ('dims', ?)", (str(DIM),))
        log("vectors reset for model", model_id, "(was", row[0] if row else "none", ")")
    return db


# Only the ids are kept in memory; a batch reads its records when it is embedded.
TURNS = """select id, conversation_id from entries
    where id > ? and json_extract(record, '$.kind') = 'tg.turn'
    and json_extract(record, '$.data.source') is not 'bot'
    and (trim(coalesce(json_extract(record, '$.data.q'), '')) != ''
        or trim(coalesce(json_extract(record, '$.data.a'), '')) != '')
    order by id"""


def turn_fields(record):
    """(q, a, ts) of a direct turn, or None for a bot turn or one without text (as project.ts turnDocs)."""
    data = (json.loads(record).get("data") or {})
    if data.get("source") == "bot":
        return None
    q = data.get("q") if isinstance(data.get("q"), str) else ""
    a = data.get("a") if isinstance(data.get("a"), str) else ""
    if not q.strip() and not a.strip():
        return None
    ts = data.get("at") if isinstance(data.get("at"), (int, float)) else 0
    return q, a, int(ts)


class Indexer(threading.Thread):
    """Embeds the turns that have no vector yet, newest first, at most BATCH per poll.

    The host runs from an SD card. One commit per batch writes a third of what a commit per turn does, and only the
    first poll reads the whole history; a stop in the middle of a batch makes at most BATCH vectors again.
    """

    BATCH = 20
    TRIES = 3  # a turn that fails this often is skipped until the next start
    LOOKBACK = 1000  # entry ids read again at each poll: they find a record that was committed after a higher id

    def __init__(self, model, data_dir, vectors, poll_s, max_rss):
        super().__init__(daemon=True)
        self.model, self.vectors, self.poll_s, self.max_rss = model, vectors, poll_s, max_rss
        self.source_path = os.path.join(data_dir, "durable.sqlite")
        self.cursor = 0  # the highest turn id read
        self.pending = {}  # entry id -> conversation id, not embedded yet
        self.failed = {}  # entry id -> failed tries
        self.skipped = set()  # ids that get no vector in this process

    def source(self):
        return sqlite3.connect(f"file:{self.source_path}?mode=ro", uri=True, timeout=10)

    def read(self):
        after = max(0, self.cursor - self.LOOKBACK)
        source = self.source()
        try:
            rows = source.execute(TURNS, (after,)).fetchall()
        finally:
            source.close()
        have = {r[0] for r in self.vectors.execute("select entry_id from vec where entry_id > ?", (after,))}
        for entry_id, conversation_id in rows:
            if entry_id not in have and entry_id not in self.skipped:
                self.pending[entry_id] = conversation_id
        if rows:
            self.cursor = max(self.cursor, rows[-1][0])

    def step(self):
        batch = sorted(self.pending, reverse=True)[: self.BATCH]
        if not batch:
            return 0
        source = self.source()
        try:
            marks = ",".join("?" * len(batch))
            records = dict(source.execute(f"select id, record from entries where id in ({marks})", batch).fetchall())
        finally:
            source.close()
        made, retry, over = [], set(), False
        for entry_id in batch:
            try:
                fields = turn_fields(records[entry_id]) if entry_id in records else None
                if fields is not None:
                    q, a, ts = fields
                    made.append((entry_id, self.pending[entry_id], ts, self.model.turn(q, a).tobytes()))
            except Exception as error:
                self.failed[entry_id] = self.failed.get(entry_id, 0) + 1
                log("turn", entry_id, "failed, try", self.failed[entry_id], "of", self.TRIES, repr(error)[:200])
                if self.failed[entry_id] < self.TRIES:
                    retry.add(entry_id)
            over = rss_mb() > self.max_rss
            if over:
                break
        # ascending ids fill the pages of the table; the turns stay pending when the commit fails
        with self.vectors:
            self.vectors.executemany(
                "insert or replace into vec(entry_id, conversation_id, ts, v) values (?, ?, ?, ?)", sorted(made)
            )
        if over:
            log("RSS", rss_mb(), "MB is over", self.max_rss, "MB: stopping")
            os._exit(3)
        self.skipped.update(set(batch) - {row[0] for row in made} - retry)
        for entry_id in set(batch) - retry:
            del self.pending[entry_id]
        if retry:  # a lack of memory can pass: wait a full poll before the next try
            time.sleep(self.poll_s)
        return len(made)

    def run(self):
        while True:
            try:
                self.read()
                done = self.step()
                if done:
                    log("embedded", done, "turns,", len(self.pending), "left; RSS", rss_mb(), "MB")
            except Exception as error:  # a locked or missing database waits for the next poll
                log("indexer:", repr(error)[:300])
                time.sleep(self.poll_s)
                continue
            # a backlog goes on at once; an empty queue waits for the next poll
            time.sleep(1 if self.pending else self.poll_s)


def serve(model, sock_path):
    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                request = json.loads(self.rfile.readline(64 * 1024) or b"{}")
                text = request.get("text")
                if not isinstance(text, str) or not text.strip():
                    raise ValueError("no text")
                v = model.query(text[:MESSAGE_CHARS])
                answer = {"v": base64.b64encode(v.tobytes()).decode(), "model": model.id}
            except Exception as error:
                answer = {"error": repr(error)[:200]}
            self.wfile.write((json.dumps(answer) + "\n").encode())

    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True

    if os.path.exists(sock_path):
        os.unlink(sock_path)
    old = os.umask(0o177)  # the socket is for the service user only
    try:
        server = Server(sock_path, Handler)
    finally:
        os.umask(old)
    return server


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    model_dir, data_dir = sys.argv[1:3]
    env = os.environ
    started = time.time()
    model = Model(model_dir, int(env.get("EMBED_THREADS", "2")))
    model.query("varm op")  # the first run allocates; measure RAM after it
    vectors = open_vectors(os.path.join(data_dir, "history-vec.sqlite"), model.id)
    log("model", model.id, "loaded in", round(time.time() - started, 2), "s; RSS", rss_mb(), "MB")
    Indexer(
        model,
        data_dir,
        vectors,
        float(env.get("EMBED_POLL_S", "20")),
        int(env.get("EMBED_MAX_RSS_MB", "320")),
    ).start()
    serve(model, os.path.join(data_dir, "embed.sock")).serve_forever()


if __name__ == "__main__":
    main()
