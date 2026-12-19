#!/usr/bin/env python3
"""Make the model files of ops/embed/worker.py from multilingual-e5-small (Xenova, int8 ONNX).

Usage: prepare.py <model_quantized.onnx> <sentencepiece.bpe.model> <durable.sqlite> <out dir>
Get the two model files from https://huggingface.co/Xenova/multilingual-e5-small (onnx/model_quantized.onnx,
sentencepiece.bpe.model from intfloat/multilingual-e5-small). Needs numpy, onnx, sentencepiece (and protobuf).

Writes to <out dir>:
- model.onnx: the graph without its word table; it takes the looked-up uint8 rows as an input.
- emb.u8 (rows x 384 uint8) with rowmap.npy: the table, the rows of the ids the history uses first, so the pages a
  search touches lie together. No row is dropped: a new word still works.
- spm.model with idmap.npy: sentencepiece with only the pieces of kept scripts (Latin, digits, punctuation, symbols,
  emoji) and of the characters in the history, for a faster load and less RAM; idmap maps a new id to the original.
The worker saves model.opt.onnx (the optimised graph) at its first start; this script deletes an old one.
"""
import json
import os
import sqlite3
import sys
import unicodedata

import numpy as np
import onnx
import sentencepiece as spm
from onnx import TensorProto, helper, numpy_helper
from sentencepiece import sentencepiece_model_pb2 as pb

TABLE = "embeddings.word_embeddings.weight_quantized"


def history_texts(source_path):
    """The texts the worker embeds, for every direct turn now in the store."""
    db = sqlite3.connect(f"file:{source_path}?mode=ro", uri=True)
    rows = db.execute("select record from entries where json_extract(record, '$.kind') = 'tg.turn'").fetchall()
    db.close()
    texts = []
    for (record,) in rows:
        data = json.loads(record).get("data") or {}
        if data.get("source") == "bot":
            continue
        q = data.get("q") if isinstance(data.get("q"), str) else ""
        a = data.get("a") if isinstance(data.get("a"), str) else ""
        texts += ["passage: " + f"User: {q}\nAnswer: {a}"[:8000], "query: " + q[:2000]]
    return texts


def split(model_path, out):
    m = onnx.load(model_path)
    g = m.graph
    w = next(i for i in g.initializer if i.name == TABLE)
    table = numpy_helper.to_array(w)
    gather = next(n for n in g.node if n.op_type == "Gather" and w.name in n.input)
    g.node.remove(gather)
    g.initializer.remove(w)
    g.input.append(helper.make_tensor_value_info(gather.output[0], TensorProto.UINT8, ["batch", "seq", table.shape[1]]))
    onnx.save(m, os.path.join(out, "model.onnx"))
    return table


def kept_char(ch, seen):
    if ch in seen or ch == "\u2581":
        return True
    o, cat = ord(ch), unicodedata.category(ch)
    if o < 0x250 or 0x1E00 <= o < 0x2000:  # Latin, Latin-1, Latin Extended
        return True
    if cat[0] in "NPSZ" and o < 0x3000:  # digits, punctuation, symbols below CJK
        return True
    return 0x1F000 <= o < 0x1FB00  # emoji


def trim(spm_path, texts, out):
    m = pb.ModelProto()
    with open(spm_path, "rb") as f:
        m.ParseFromString(f.read())
    seen = set("".join(texts))
    keep = [i for i, p in enumerate(m.pieces) if p.type != 1 or all(kept_char(c, seen) for c in p.piece)]  # 1 = normal
    new = pb.ModelProto()
    new.CopyFrom(m)
    del new.pieces[:]
    new.pieces.extend(m.pieces[i] for i in keep)
    with open(os.path.join(out, "spm.model"), "wb") as f:
        f.write(new.SerializeToString())
    idmap = np.array(keep, dtype=np.int64)
    np.save(os.path.join(out, "idmap.npy"), idmap)
    full = spm.SentencePieceProcessor(model_file=spm_path)
    small = spm.SentencePieceProcessor(model_file=os.path.join(out, "spm.model"))
    ids = [full.encode(t) for t in texts]
    bad = sum(i != idmap[small.encode(t)].tolist() for i, t in zip(ids, texts))
    return ids, {"pieces": len(m.pieces), "kept": len(keep), "texts": len(texts), "split differently": bad}


def reorder(table, ids, out):
    # the model's ids carry the fairseq offset (+1; unknown = 3) and <s> = 0, </s> = 2
    seen = {0, 2, 3} | {p + 1 if p else 3 for i in ids for p in i}
    first = np.array(sorted(seen), dtype=np.int64)
    order = np.concatenate([first, np.setdiff1d(np.arange(len(table)), first)])
    rowmap = np.empty(len(table), np.uint32)
    rowmap[order] = np.arange(len(table), dtype=np.uint32)
    table[order].tofile(os.path.join(out, "emb.u8"))
    np.save(os.path.join(out, "rowmap.npy"), rowmap)
    return {"rows": len(table), "seen rows": len(first), "seen MiB": round(len(first) * table.shape[1] / 2**20, 1)}


def main():
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    model_path, spm_path, source_path, out = sys.argv[1:5]
    os.makedirs(out, exist_ok=True)
    texts = history_texts(source_path)
    table = split(model_path, out)
    ids, trimmed = trim(spm_path, texts, out)
    ordered = reorder(table, ids, out)
    stale = os.path.join(out, "model.opt.onnx")
    if os.path.exists(stale):
        os.unlink(stale)
    print(json.dumps({"turn texts": len(texts) // 2, **trimmed, **ordered}))


if __name__ == "__main__":
    main()
