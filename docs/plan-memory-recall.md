# Plan: recall that fits the user's message (ideas from mem0)

Status 20/12-2026. Steps 1-3 are built and live. Step 4 became "all facts in the seed file" (see "Step 4 measured"). Source: the mem0 study in topic 12430 (turn of 19/12).

## Goal
1. **Recall:** a new session gets the memory items and old turns that match the user's message, not only the
   newest items. Today `memoryLines` cuts facts by priority and age (`SEED_FACT_CHARS`, 4000), and the seed
   says "20 facts are left out here". Those facts can be the ones the message needs.
2. **Hybrid search:** `pd search` also finds text with the same meaning, not only the same words (BM25 in
   `docs_fts`). Examples: "varmepumpe" and "luft til vand", "skur" and "carport", Danish word forms.

## Facts (measured 19/12 on pi-ork)
- History index: 8585 documents, 5716 entries, 10.8 MB text. Of these, 1514 `tg.turn` (say + reply, a reply
  averages 1400 characters). `history-index.sqlite` is 22.5 MB; `durable.sqlite` is 40 MB.
- pi-ork: 954 MB RAM, about 520 MB available; Node 24.18 with `node:sqlite`.
- Embeddings for all 1514 turns: about 600k tokens, about 0.01 $ with `text-embedding-3-small` (0.02 $ per 1M).
  1514 vectors × 768 floats = 4.6 MB. A brute-force cosine over a few thousand vectors takes milliseconds in
  plain JS: no vector database (Qdrant, pgvector, sqlite-vec) is needed.

## Design
### Step 1: embeddings next to the index
- New table `vec(doc integer primary key, model text, dims integer, v blob)` in `history-index.sqlite`, for
  `tg.turn` (say + reply joined, cut at about 8000 characters) and for memory items (`tg.memory`, key = topic + item id).
- Filled in the background by the index's catch-up, in batches of 64, after the FTS commit. A failed embedding
  call leaves the row out; the next catch-up tries again. Search works without vectors (BM25 only).
- Provider: an embedding API, never a local model (RAM). Candidates: OpenAI `text-embedding-3-small` (the bot
  can use `OPENAI_STT_API_KEY`; not checked that it is set on pi-ork) or Gemini `gemini-embedding`. Step 3 chooses on Danish recall.
- Store the model name per row: another model rebuilds the vectors, like `extract_version` rebuilds the FTS.

### Step 2: hybrid search in `pd search`
- Run BM25 (as now) and cosine (query embedded once) in parallel; fuse with reciprocal rank fusion
  (score = Σ 1/(60 + rank)). No reranker model.
- The existing filters (`--topic`, kind, author) apply to both lists. Without an API key, or when the call fails
  within 3 s, `pd search` gives BM25 alone, as now.

### Step 3: eval before the recall goes live
- 30 real questions from the topics' history, each with the entry ids that answer it (written by hand, with
  Danish synonyms and word forms). Measure recall@5 for BM25, cosine and hybrid; also for the two embedding
  models. Script in `ops/`, like `ops/memory-eval.ts`.
- Go on only when hybrid beats BM25 clearly (for example +15 points recall@5) and costs less than 3 s.

### Step 4: recall in the seed
- `seedFor(source, message)` already gets the user's message. Embed the message once, then add a section
  "Related to this message" to the seed: the best 5 facts among those `memoryLines` left out, and the best
  3 older turns outside the seed's 16 turns (a turn as one line: id, date, user's message, the first 300
  characters of the answer).
- Budget: at most 2000 characters, and only hits above a score threshold that step 3 sets. No hit, no section.
- Only in a new session (seed, rotation, compaction notes). Not in every turn: a section per message would
  break the prompt cache and cost tokens in each turn.

## Eval result (step 3, 19/12-2026)
Test files: `~/projekter/chats/telegram-main/recall-eval/` (README there). 30 questions in 3 groups of 10:
same words, other words, short and vague messages in the user's style.

| Method | Top 5 | Top 1 | Price, all turns |
|---|---:|---:|---:|
| BM25 (`pd search`) | 23/30 | 18/30 | 0 |
| OpenAI `text-embedding-3-small`, hybrid | 29/30 | 25/30 | 0.016 $ |
| Gemini `gemini-embedding-2`, hybrid | 29/30 | 26/30 | 0.154 $ |
| `multilingual-e5-large`, hybrid | 29/30 | 24/30 | 0.006 $ |

- Hybrid beats BM25 by 20 points in the top 5, more than the 15-point limit. BM25 found nothing for 3 of
  the 10 questions in other words.
- Choice: OpenAI `text-embedding-3-small` through OpenRouter. It is as good as the others within the
  test's noise, cheap, and a query takes 0.35 s (median). e5 cuts a turn at 512 tokens.
- Limits: only 30 questions, and the same person wrote the questions and the gold answers.

### Without paid calls: a local model (19/12-2026)
| Method | Top 5 | Top 1 | Note |
|---|---:|---:|---|
| e5-small, cosine | 28/30 | 23/30 | 118 MB |
| EmbeddingGemma, hybrid | 28/30 | 22/30 | slow |
| e5-base, hybrid | 26/30 | 20/30 | 278 MB |
| potion (static), hybrid | 25/30 | 19/30 | weak |

- `multilingual-e5-small` (int8 ONNX) is the local choice: 28/30 against OpenAI's 30/30 and BM25's 23/30.
- On pi-ork with Python onnxruntime: load 1.4 s, query 0.07 s, about 270 MB RAM while it runs, a long turn
  about 3 s. `onnxruntime-node` cannot run on the Pi 3B+ CPU (Illegal instruction); WASM is not tested.
- Proposal (dropped 19/12): no resident process; the model per call. A slim resident worker uses less RAM.

### Built (20/12-2026, commit cabe0b4)
- `ops/embed/prepare.py`: cuts the word table out of the graph (memmap, ids of the history first), trims
  sentencepiece to 115k of 250k pieces. `ops/embed/worker.py`: resident, 2 threads, no spinning, saved
  optimised graph; stops itself above 320 MB (the user service has no memory cgroup).
- Turn vector: mean of "passage: User: q / Answer: a" (cut at 512 tokens) and "query: " + q. Score: cosine minus
  0.5 times the dot product with the topic's mean vector (hubness). Fusion with BM25: RRF k=10, meaning x2, depth 30.
- Test with 213 questions (150 written by Astra, 33 real queries): top 5 of BM25 115, of the fusion 163;
  paraphrases 3/50 against 22/50 in top 1. Details: chats/telegram-main/recall-eval/README.md.
- On the host: load 1.5-3.7 s, 132-183 MB, query 0.13 s, about 20 turns a minute at nice 10.

### Step 4 measured: facts by message are not worth it (20/12-2026)
172 real session starts with left-out facts (memory as it was then); Astra graded the 2974 left-out facts without
seeing any ranking. 28 starts needed at least one left-out fact, 73 facts in all.

| Extra facts shown | Needed found | Characters |
|---|---:|---:|
| Newest 1500 characters | 33/73 | 1284 |
| Best by message (e5 + BM25), 1500 | 42/73 | 1286 |
| All | 73/73 | 2974 |

- Choice: show all. The left-out facts go to the top of the seed file; the memory in front of the message is unchanged.
  Cost on the 9 topics with left-out facts: 1500 tokens more per new session on average, 300 to 3700.
- Older turns by message: not built. Of 246 new sessions 32 ran `pd search` and 4 opened an older turn, too few to measure.
- Limits: one model graded, and it saw the answer that was given; one case holds 17 of the 73 facts.
- Data and scripts: `chats/telegram-main/recall-eval/facts/`.

### Marks for outdated search hits: measured, not built (20/12-2026)
155 real `pd search` queries run again (1119 turns shown); Astra graded each row against newer turns and the notebook.
- 97 turns (9 %) are outdated. For 38 of them, in 30 queries (19 %), no newer row in the list shows the correct state.
- Items the notebook removed are no sign of it: in a sample of 120, 19 were replaced (16 %); the others are still true,
  merged or history. A mark from them would cover 370 turns, 33 of them outdated (9 %), and miss 64 of 97.
- A line with two newer turns shows the correction in 4 to 8 of the 38 cases, by how the turns are chosen.
- Limits: one model graded, with at most 6 newer turns and 8 notebook items per query as evidence.
- Data and scripts: `chats/telegram-main/recall-eval/stale/`.

### Rules checked by code before an answer is sent: counted, not built (20/12-2026)
Answers since each rule began (tables: 944 by Claude and 132 by other models since 8/12).
- Claude: over 4 columns 2, link in a cell 1, no blank line 0, of 476 tables. "pi-ork" in prose after the rule: 1 of 104.
- Other models: links in cells 14 answers, over 4 columns 3, no blank line 2. Several link cases are lists the user asked for.
- A direct .apk link: 2 ever (15/12 on account 1, 20/12 on account 2). The two accounts had separate auto-memories;
  since 20/12 they share one for `telegram-main` and `heating-hub` (account 2 links to account 1).
- Data and scripts: `chats/telegram-main/recall-eval/rules/`.

## Not taken over from mem0
- **mem0 itself:** Python 3.10-3.12, Qdrant, spaCy and an OpenAI LLM by default. Too heavy for pi-ork.
- **ADD-only memory:** the budget of 12000 characters needs the update model to remove items.
- **Graph memory:** gone from mem0's open-source version; no need here.
- **Memory across topics:** the global rules are in CLAUDE.md already. Maybe later.

## Open questions
- Should `pi.tool-result` documents also get vectors? They are 1618 documents at 3700 characters on average;
  probably not, because they are noisy and cost the most.
- Order of work: steps 1-3 first (they also help agents that run `pd search`), step 4 after the eval.

## Estimate
Steps 1-2: about 300 lines plus tests. Step 3: the 30 questions take the most time. Step 4: about 100 lines.
