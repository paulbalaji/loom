# Retrieval evaluation

For native model comparisons, see [local inference on Apple Silicon](local-inference.md).

From the repository root, run `npm ci` and then the focused suite.

```sh
node --test test/retrieval.test.mjs test/scale.test.mjs
```

The default run uses disposable Miniflare storage, synthetic notes and the real Worker search route. It needs no API keys, network access or local archive.

To add hybrid and semantic retrieval, set `LOOM_EVAL_MODEL` to the name of an installed local embedding model. For example, with Ollama running locally and `all-minilm` already installed, run the following command.

```sh
LOOM_EVAL_MODEL=all-minilm node --test test/retrieval.test.mjs
```

Only the evaluation worker forwards embedding requests to `http://127.0.0.1:11434/api/embed`. The run checks the number of passages indexed and fails on a fallback to keyword-only search. Hybrid retrieval uses the production ranking. For semantic-only retrieval the fixture clears its own disposable FTS index after the hybrid run. This keeps the same embeddings, model filter, visibility checks and cosine threshold.

## Native comparison

Build the [Zig service](native-service.md) and run `node --test test/retrieval.test.mjs test/native-retrieval.mjs`. Both tests use the same synthetic source history, filters, questions and scoring. Each creates a disposable archive. Set `LOOM_EVAL_MODEL` only to opt in to sending this synthetic corpus and queries to an installed local Ollama model. A native hybrid run fails if it falls back to keyword search.

### Local model results

Hybrid search recovered the cycling and dog vaccination paraphrases that keyword search missed. Both backends still missed the railway paraphrase. Semantic search alone missed the literal veterinarian question as well. A keyword match on “bicycle” returned evidence for an unsupported question about its colour, so a hit alone cannot establish that an answer is supported.

Each row shows macro recall@5 over nine answerable questions. Both backends returned the same scores in all six runs. Filters supply known metadata for questions 8 and 9 only.

| Filters | Keyword | Hybrid | Semantic |
| --- | ---: | ---: | ---: |
| None | 0.444 | 0.833 | 0.778 |
| Entity or time | 0.667 | 0.889 | 0.778 |

Both keyword and hybrid search returned no hits for one of two unsupported questions. Semantic search returned no hits for both. These are small synthetic checks. Keep the model opt-in and evaluate on a larger corpus before changing thresholds.

| Median of six runs | Zig service | Worker in Miniflare |
| --- | ---: | ---: |
| Initial index (ms per 12 passages) | 38.54 | 49.94 |
| Unfiltered keyword p50 (ms/query) | 0.52 | 1.09 |
| Unfiltered hybrid p50 (ms/query) | 4.45 | 6.35 |
| Unfiltered semantic p50 (ms/query) | 5.20 | 5.83 |
| Filtered keyword p50 (ms/query) | 0.46 | 1.11 |
| Filtered hybrid p50 (ms/query) | 3.94 | 6.61 |
| Filtered semantic p50 (ms/query) | 3.41 | 5.81 |

The [run data](benchmarks/retrieval.json) records timings, incomplete questions and the model digest. We used 384-dimensional `all-minilm` in Ollama 0.40.25 on an Apple M5 Pro running macOS 27.3 with Node 26.15.1, Zig 0.17.1 ReleaseSafe, SQLite 3.54.1 and Miniflare 5.20261217.1. We warmed the model with one embedding and alternated which backend ran first, starting with Zig. Each test process used a fresh archive.

To repeat one pair with the model installed and Ollama running locally, run these commands separately. Reverse their order for the next pair.

```sh
LOOM_EVAL_MODEL=all-minilm node --test test/native-retrieval.mjs
LOOM_EVAL_MODEL=all-minilm node --test test/retrieval.test.mjs
```

## Interpreting the output

The fixture contains 12 current passages and one superseded version. Each source has one passage. It indexes the original recital venue before correcting it and replaying the old version. Retrieving the old ID fails the test.

| Question numbers | Expected evidence                                                 |
| ---------------- | ----------------------------------------------------------------- |
| 1 to 4           | Exact keyword matches, including the corrected venue              |
| 5 to 7           | Paraphrases of the first three requests with no matching keywords |
| 8                | Two of eight briefings linked by an explicit alias                |
| 9                | Two briefings overlapping 09:15 inclusive to 09:30 exclusive UTC  |
| 10 and 11        | No supporting evidence, with one query sharing a keyword          |

For each of the nine answerable questions, divide distinct relevant source IDs in the first five hits by the number of relevant IDs. The mean of those fractions is macro recall@5. `incomplete` lists the question numbers with missing evidence. `empty` counts how often questions 10 and 11 returned zero hits. A keyword match can still be irrelevant to the question.

`structured=true` supplies the known person or time range for questions 8 and 9. The unfiltered control uses the same question text and omits that information. The benchmark gives the service those filters explicitly. It measures no natural-language inference of dates or identities.

Each p50 covers 11 sequential local queries, including query embedding when enabled. The Worker calls Ollama through the Miniflare adapter. The native client embeds before calling the Zig service. Initial indexing time covers the first 12 passages in one Worker tick or one native indexing batch and excludes the correction. These timings include local orchestration and cannot establish production throughput or Vectorize costs.

Separate deterministic tests use fixed vectors to check numerical ranking and a 17-passage model change across two batches. They check that keyword search remains available and a query cannot use embeddings from the previous model. Those vectors do not contribute to reported recall.

## Held-out answer quality

The [new questions](../test/answer-fixture.mjs) were frozen in `a37727b` before the first run. Keep the earlier 11 questions for development. This second set has eight answerable questions, six unsupported questions and nine current notes. It includes overlapping classes, a negated location and a corrected boat departure. The old version is indexed before replacement. A stale hit or citation fails the run.

Nomic recovered two paraphrases missed by both keyword search and MiniLM. All three paths returned hits on five of six unsupported questions. Finding relevant text alone did little to tell us whether the answer was present.

| Measurement per backend | Keywords | MiniLM | Nomic v1.5 |
| --- | ---: | ---: | ---: |
| Embedding model size (bytes) | 0 | 45,960,996 | 274,302,450 |
| Sources recovered at 5 (of 8) | 6 | 6 | 8 |
| Unsupported questions with hits (of 6) | 5 | 5 | 5 |
| Zig search p50 (ms/query, 14 queries) | 0.62 | 4.78 | 7.34 |
| Worker search p50 (ms/query, 14 queries) | 1.56 | 7.67 | 10.10 |

### When the reviewer accepted a made-up number

Three proposals said a torch needed **3 AAA cells**. The cited sentence only specified AAA cells. Qwen approved all three in its second call. Loom now withholds an answer containing a numeric token missing from the exact quotes, even when a quote cuts a longer number short. An answer with the right digits can still attribute them to the wrong thing.

The controlled comparison replayed the same synthetic proposals and review decisions through the new check. The last column comes from fresh generations and includes sampling variation. Four paths repeat the same questions, so these totals cover 14 distinct questions.

| Outcome | Original | Same replies with check | Fresh run with check |
| --- | ---: | ---: | ---: |
| Answerable, correct with citation (of 32) | 26 | 26 | 26 |
| Answerable, withheld (of 32) | 6 | 6 | 6 |
| Unsupported, answered (of 24) | 7 | 4 | 3 |
| Unsupported, withheld (of 24) | 17 | 20 | 21 |
| Invalid model outputs (of 56) | 0 | 0 | 0 |

Remaining failures included giving a pier instead of a boat name and repeating where a coat was no longer located. [Issue #44](https://github.com/paulbalaji/loom/issues/44) tracks direct answers and negative evidence. Keep current defaults. Use new questions to evaluate future changes since these examples have informed the numeric check.

| Initial run | Correct (of 8) | Answerable withheld (of 8) | Unsupported withheld (of 6) | Unsupported answered (of 6) | Generation p50 (ms/query with hits) | Queries timed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Zig + MiniLM | 5 | 3 | 5 | 1 | 924.09 | 11 |
| Worker + MiniLM | 5 | 3 | 4 | 2 | 814.20 | 11 |
| Zig + Nomic | 8 | 0 | 3 | 3 | 1,059.24 | 13 |
| Worker + Nomic | 8 | 0 | 5 | 1 | 1,038.55 | 13 |

### Repeat the evaluation

With dependencies and the pinned Zig installed, run `npm run bench:answers` for keyword retrieval without a model. For generation, install the three named models in local Ollama and use its loopback endpoint. To measure hybrid retrieval alone, omit `LOOM_EVAL_CHAT_MODEL`.

```sh
npm run build:service
for model in all-minilm nomic-embed-text:v1.5; do
  LOOM_EVAL_MODEL="$model" LOOM_EVAL_CHAT_MODEL=qwen2.5:7b node scripts/bench-answers.mjs
done
```

The [run artifact](benchmarks/answers.json) records model digests, byte sizes, versions, question numbers and timings. Each run used fresh disposable stores on an Apple M5 Pro, local Ollama with cloud disabled and a warmup request per model. Search includes query embedding. The same Node process calls Loom's answer function on each backend's first five hits with empty history, without storing a conversation. Generation includes one or two calls to Qwen2.5 7B (4,683,087,332 bytes). Results use one unseeded pass per path, Zig first. Initial generation timing includes local capture of synthetic model replies for replay. Only aggregate scores and question IDs are published. The replay is a diagnostic of the original outputs. Fresh runs exercise the current policy.

Both embedding models use Loom's standard unprefixed inputs. A [task-specific Nomic prefix](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5) would require a separate evaluation. Each supported question has one expected source. A correct answer must match its expected value and cite that value verbatim from the right passage. This automated check can miss paraphrases and unrelated extra claims. Any answer to an unsupported question counts as a failure. No hits, a model decline, a negative review and the number check count as abstentions. Malformed proposals, quote mismatches and malformed verdicts count as invalid outputs separately. Transport errors stop the run.

## Direct answer review

Keep the current reviewer. Requiring it to return an exact value for each requested fact gave the same decisions on all 48 trials. Both reviewers rejected a correct answer about a titanium frame in every round. Neither accepted an unsupported reply in this set. The [earlier run](#held-out-answer-quality) shows why this small result cannot establish reliability.

The [fixture](../test/direct-fixture.mjs) and [scorer](../test/direct-metrics.mjs) were frozen at `3e6128b`. Eight questions each have one supported scenario and one near miss with a single passage replaced. Both passages go directly to the generator with no search or history. The pairs include explicit negative evidence, an expired plan, competing dates and a two-source question.

Each of three rounds generated a new proposal for each scenario. Of 48 attempts, 36 reached review. The remaining 12 stopped at the proposal or number checks. Both reviewers received the identical checked draft, quotes and surrounding passages in alternating order. The experimental reviewer also had to provide one or more verbatim spans inside the quoted evidence. Substring matching cannot prove that a value answers the question. The scorer checks expected values and passage references. It can miss paraphrases or extra contradictory claims. Inspect the [synthetic proposals, decisions and citations](benchmarks/direct.jsonl) alongside the original passages. IDs start at 1 in fixture order.

| Outcome | Current reviewer | Experimental reviewer |
| --- | ---: | ---: |
| Correct answers (of 24 supported trials) | 18 | 18 |
| Withheld before review (of 24 supported trials) | 3 | 3 |
| Rejected in review (of 21 supported drafts) | 3 | 3 |
| Withheld before review (of 24 unsupported trials) | 9 | 9 |
| Rejected in review (of 15 unsupported drafts) | 15 | 15 |
| Unsupported replies accepted (of 15 unsupported drafts) | 0 | 0 |
| Malformed verdicts (of 36 reviews) | 0 | 0 |

Run `LOOM_EVAL_CHAT_MODEL=qwen2.5:7b npm run --silent bench:direct` with a trusted local Ollama server. The [runner](../scripts/bench-direct.mjs) emits one JSON record per trial, including synthetic proposals that normal chat would withhold. A failed request stops the run. Confirm all 48 records are present before scoring. The recorded run used `07a2b72`, Node 26.15.1, Ollama 0.40.25 with cloud disabled and the [same Qwen digest](benchmarks/answers.json) as the earlier test. The three rounds reuse the same eight pairs.

### Number formatting

The count question was withheld before review in every round. Its source spelled out “twelve”. The stored reason establishes a number mismatch without retaining that rejected draft. A [separate proposal experiment](benchmarks/numbers.json) tested ten new questions twice per instruction in alternating order. It used the same local model and the proposal stage at `07a2b72`. The extra instruction asked for the source's exact numeric wording and formatting, including words, units and leading zeros, without conversion or calculation. A separate replay removed a leading zero before a decimal point in rejected drafts and repeated the quote check. It left identifier zeros intact.

| Proposals passing before review | Standard | Copy instruction | Standard with decimal replay | Copy with decimal replay |
| --- | ---: | ---: | ---: | ---: |
| Supported (of 14) | 10 | 12 | 12 | 14 |
| Unsupported (of 6) | 4 | 4 | 4 | 4 |

The copy instruction helped on one repeated count. The replay matched “0.5” with “.5” on one repeated measurement. Both variants still proposed unrelated or conflicting quantities. No reviewer ran in this experiment. Keep the production prompt and literal matching. The production check now includes leading decimal punctuation in the original token, so “5 metres” cannot pass on a quote cut from “.5 metres”. Reformatting to “0.5 metres” can still lead to abstention.

## Follow-up questions

Keep reference resolution opt-in. Qwen3.5 9B is a useful starting point on this Mac. Expanding the question raised its score from 17 to 22 correct out of 22 answerable trials. Its median expanded turn took 1.72 seconds, compared with 4.63 seconds for Qwen3.8 27B at the same score. A correct final answer can hide a bad subject selection. In both repetitions of the supported mural question, it picked the suggested artist Kira as the subject even though the correct answer was Nico. Check the subject and the citation together.

### Answerable questions

Each model saw 11 synthetic questions twice. Plain uses the latest question. Expanded allows the model to copy a subject from the preceding owner question. Each column counts outcomes out of 22. A wrong citation counts as a wrong answer.

| Ollama tag | Correct plain | Correct expanded | Wrong plain | Wrong expanded | Withheld plain | Withheld expanded |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| qwen2.5:7b | 16 | 17 | 1 | 1 | 5 | 4 |
| qwen3.5:4b-q4_K_M | 11 | 15 | 1 | 1 | 10 | 6 |
| qwen3.5:4b-q8_0 | 11 | 16 | 4 | 3 | 7 | 3 |
| qwen3.5:9b-q4_K_M | 17 | 22 | 1 | 0 | 4 | 0 |
| qwen3.8:27b-q4_K_M | 17 | 22 | 0 | 0 | 5 | 0 |

### Controls and timing

Each question had a matched control with missing or ambiguous evidence. A reply on a control means the service returned an answer where the fixture required abstention. The raw outcome label is `unsupported`. This conservative measure also counts replies that list both possible owners or say the answer is unknown. See the [actual replies, quotes, timings and decisions](benchmarks/followups.jsonl) to distinguish them. Withheld includes failed validation, rejected drafts and explicit abstentions.

| Ollama tag | Replies plain / 22 | Replies expanded / 22 | Withheld plain / 22 | Withheld expanded / 22 | Median plain (ms) | Median expanded (ms) | Model (GB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| qwen2.5:7b | 9 | 7 | 13 | 15 | 874.5 | 1006.5 | 4.68 |
| qwen3.5:4b-q4_K_M | 6 | 4 | 16 | 18 | 645 | 873 | 3.32 |
| qwen3.5:4b-q8_0 | 7 | 4 | 15 | 18 | 926.5 | 1073 | 5.16 |
| qwen3.5:9b-q4_K_M | 12 | 7 | 10 | 15 | 1434.5 | 1722 | 6.55 |
| qwen3.8:27b-q4_K_M | 9 | 6 | 13 | 16 | 4054 | 4628.5 | 17.74 |

Timing covers 44 turns per column, including keyword search, model calls and saving. The expanded column adds the resolver time. It excludes initial archive setup and model preload. Model size is the decimal GB reported by Ollama on disk. Timing depends on reply length, abstentions, prompt caching and other activity on this laptop.

Increasing the 4B model from Q4 to Q8 added one correct answer with expansion, but wrong answers increased from one to three and the median rose by 200 ms. The small sample does not support recommending the larger 4B download.

### What the CLI would do

The experiment reused the plain result when no subject was found. The [opt-in CLI](native-service.md#resolve-a-follow-up) instead requests a more specific question if no subject was identified or the model returned just a pronoun. Applying this stricter rule to the same recorded trials gives the following counts out of 44 if the flag were supplied every time, including for self-contained questions. This is an offline replay.

| Ollama tag | Needs a subject | Correct | Wrong | Replies on controls | Other withheld |
| --- | ---: | ---: | ---: | ---: | ---: |
| qwen2.5:7b | 31 | 6 | 0 | 2 | 5 |
| qwen3.5:4b-q4_K_M | 24 | 9 | 0 | 1 | 10 |
| qwen3.5:4b-q8_0 | 21 | 12 | 0 | 1 | 10 |
| qwen3.5:9b-q4_K_M | 24 | 12 | 0 | 2 | 6 |
| qwen3.8:27b-q4_K_M | 20 | 14 | 0 | 4 | 6 |

The two 9B control replies left by the stricter check explicitly said the relevant fact was missing or unknown. The 27B model also picked Ruby both times after “Did Ruby meet Ewa at the summit?” and “Which language does she speak?”. A valid quote about Ruby cannot tell us which person the owner meant. See [#52](https://github.com/paulbalaji/loom/issues/52).

A separate end-to-end check used Qwen3.5 9B with the opt-in flag, a Cedar ferry departing at 08:20 and a local train leaving at 09:30. After asking where the ferry departed from, “When does it leave?” returned 08:20 with a ferry citation. History preserved the question and subject through restart. Replacing the ferry note removed both turns.

### Reproduce the comparison

The [fixtures](../test/followup-fixture.mjs) were frozen in `531560d` and `dc94747`. The [runner](../scripts/bench-followups.mjs) at `e7f747f` used disposable Zig archives. Within each trial, both variants received identical prior turns. Prior questions used excerpts except for the model switch, which used Qwen2.5 3B. Editing a source removed its dependent history before the follow-up. Each changed query went through search, proposal, review when a draft passed validation, and a second search under the write lock. Order alternated by pair and round. Scoring requires the expected value in the reply and a quote from the correct source, and excludes a known competing value. It cannot establish full entailment. The two rounds repeat the same cases, and generation is stochastic.

Measured with Zig 0.17.1, Node 26.15.1 and Ollama 0.40.25 on an Apple M5 Pro with 48 GB unified memory. Local inference used a 4096-token context, one request at a time, cloud disabled and `think: false`. A pilot with Qwen2.5 0.5B timed out during prior generation and was discarded. The 4B Q8 run used the same protocol after the CLI gained the opt-in flag, with that flag off. Models used their own sampling defaults. Runs were sequential, and other downloads and development work overlapped some trials. Use the [local server precautions](native-service.md#read-only-questions) and install Qwen2.5 3B and the target model before running.

```sh
npm run build:service
LOOM_EVAL_CHAT_MODEL=qwen3.5:9b-q4_K_M npm run --silent bench:followups > /tmp/loom-followups.jsonl
node scripts/score-followups.mjs /tmp/loom-followups.jsonl
node scripts/score-followups.mjs
```

| Ollama tag | Quantization | Model digest |
| --- | --- | --- |
| qwen2.5:7b | Q4_K_M | `845dbda0ea48ed749caafd9e6037047aa19acfcfd82e704d7ca97d631a0b697e` |
| qwen3.5:4b-q4_K_M | Q4_K_M | `d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04` |
| qwen3.5:4b-q8_0 | Q8_0 | `e15635ee93129fd2086640926e900c37589c5167561104abc3914bd6644c7e07` |
| qwen3.5:9b-q4_K_M | Q4_K_M | `56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90` |
| qwen3.8:27b-q4_K_M | Q4_K_M | `25b843619e944cd0ae6069f94ff4e5e26a16e109ccbc0a66a0f05979ed70098e` |
| qwen2.5:3b | Q4_K_M | `357c53fb659c5076de1d65ccb0b397446227b71a42be9d1603d46168015c9e4b` |

## Clarifying questions

Keep [follow-ups opt-in](native-service.md#resolve-a-follow-up). Asking Qwen3.5 9B for all plausible subjects made it possible to offer a choice. On fresh ambiguous examples it still guessed four times in twelve, twice as often as the old prompt. A citation can support an answer about the wrong person.

The CLI now pauses if a lone suggestion leaves another possible name or an explicit alternative in the previous question. That check stopped all eight guesses when **replayed** on these ambiguous examples. It also interrupted many clear questions. A capitalized weekday or city can trigger confirmation. Two lowercase objects can escape it.

| Six fresh pairs, two rounds | Previous CLI | List prompt | With confirmation (replay) |
| --- | ---: | ---: | ---: |
| Ambiguous, chose a subject automatically | 2/12 | 4/12 | 0/12 |
| Ambiguous, answered after guessing | 2/12 | 2/12 | 0/12 |
| Ambiguous, offered both exact subjects | 0/12 | 7/12 | 7/12 |
| Clear, correct cited answer immediately | 5/12 | 9/12 | 2/12 |
| Clear, asked for clarification or restatement | 7/12 | 1/12 | 9/12 |
| Clear, chose an incorrect or partial subject | 0/12 | 2/12 | 1/12 |

| Twelve development pairs, two rounds | Previous CLI | List prompt | With confirmation (replay) |
| --- | ---: | ---: | ---: |
| Ambiguous, chose a subject automatically | 6/24 | 4/24 | 0/24 |
| Ambiguous, answered after guessing | 5/24 | 4/24 | 0/24 |
| Ambiguous, offered both exact subjects | 0/24 | 19/24 | 19/24 |
| Clear, correct cited answer immediately | 12/24 | 21/24 | 8/24 |
| Clear, asked for clarification or restatement | 12/24 | 0/24 | 14/24 |
| Clear, chose an incorrect or partial subject | 0/24 | 1/24 | 0/24 |

When both subjects were offered exactly, the runner selected the first expected subject in round one and the second in round two. Qwen gave a correct cited answer on 5/7 fresh retries and 18/19 development retries. It withheld the other three. These denominators exclude cases where the options were incomplete. Empty lists, partial choices and single suggestions never count as offering both subjects.

The [development set](../test/clarification-fixture.mjs) informed the prompt after a pilot. The [six fresh pairs](../test/clarification-holdout.mjs) were held back from prompt tuning. We added confirmation **after** seeing both sets. Its replay counts only answers that would still go through, without predicting how the owner would respond. It needs [independent validation](https://github.com/paulbalaji/loom/issues/56).

In a separate live local check, Qwen suggested only Ruby after “Did Ruby meet Ewa at the summit?” and “Which language does she speak?”. The CLI paused. After a restart, choosing Ewa returned “Polish” with the quote “Ewa speaks Polish.” Reusing the old choice failed.

### Reproduce the clarification results

Each synthetic trial used two notes in a disposable Zig archive, identical initial excerpts in separate threads, keyword search and alternating order by pair and round. Only the prior question changes between a clear and an ambiguous example. A correct answer needs the full subject (an initial “the” is optional), the expected value in the reply and in a quote from its source, and no competing value in the reply. The rounds repeat questions and sampling is stochastic.

The [72 recorded trials](benchmarks/clarification.jsonl) used the 9B Q4_K_M digest and local settings above. Ollama returned HTTP 500 after 18 trials. We kept the completed rows and restarted at the first unfinished pair member. The resumed CLI also checked that the thread head was unchanged before showing choices. No concurrent writes occurred. The prompt and scoring stayed fixed.

Score the saved rows from the repository root with `node scripts/score-clarification.mjs`. To rerun the list experiment before confirmation, use revision `a6da1be` with local Ollama and the model installed. Running these commands on current main exercises the confirmation check directly, so the list column already includes its pauses.

```sh
npm run build:service
npm run --silent bench:clarification > /tmp/loom-clarification.jsonl
node scripts/score-clarification.mjs /tmp/loom-clarification.jsonl
```

## When to confirm a single suggestion

Keep the interruption when another name could fit. A proposed rule ignored capitalized words after “in” for questions about people. It helped with “Inez in Rotterdam”, but also discarded Ewa in “Did Ruby confide in Ewa?”. We dropped that rule from chat. The CLI now ignores a weekday modifier such as “on Sunday” for a capitalized subject. It also checks for competing nouns even when the model bundles them into one suggestion.

The smaller change saved two interruptions on the same clear question about Penn Hall, repeated twice. All 24 ambiguous trials still paused. This is a limited gain. Capitalization alone cannot reliably distinguish names from places, and a missed lowercase option can still change an answer.

| Metric | Previous rule | Broader experiment | Shipped rule |
| --- | ---: | ---: | ---: |
| Clear, interrupted | 13/24 | 7/24 | 11/24 |
| Clear, correct cited answer immediately | 11/24 | 17/24 | 13/24 |
| Clear, correct after owner supplied subject | 13/13 | 7/7 | 11/11 |
| Ambiguous, chose automatically | 0/24 | 0/24 | 0/24 |
| Ambiguous, correct after owner supplied subject | 24/24 | 24/24 | 24/24 |
| Clear, median to first answer or prompt (ms, n=24) | 1,038 | 1,780 | 1,620 |
| Clear, median to answer excluding human delay (ms, n=24) | 1,874 | 1,874 | 1,874 |
| Ambiguous, median to first prompt (ms, n=24) | 569 | 569 | 569 |
| Ambiguous, median to answer excluding human delay (ms, n=24) | 1,851 | 1,851 | 1,851 |

The [twelve new synthetic pairs](../test/confirmation-fixture.mjs) cover people, ownership and locations. We froze the pairs in `3cbaf24` and the broad experiment in `e8db485`. The narrower rule came after review and is a replay on those same [48 measured trials](benchmarks/confirmation.jsonl). The earlier [clarification set](#clarifying-questions) served only as a regression check.

Each trial ran the local Qwen3.5 9B Q4_K_M resolver once. All policies used its exact list. A simulated owner supplied the intended full phrase at every pause, even when the list was incomplete or empty. We alternated the intended subject by round. The totals after a choice assume perfect corrections. They do not measure how often the menu alone suffices.

We timed resolution and the named chat command separately using the same model, tool versions, digest and local settings as above. We used the explicit subject path in a disposable Zig archive for each distinct phrase. All three rules ended up using the same phrase per trial. The times therefore reuse the same measured work. A prompt costs just the resolver time in this estimate, while an answer also includes retrieval, generation, review and append. Archive setup, the prompt's head recheck, policy evaluation and owner response time are excluded. A faster first response can just mean more clarification prompts.

Run `node scripts/score-confirmation.mjs` to verify the table without a model. To generate new rows with the specified local model, run the following.

```sh
npm run build:service
npm run --silent bench:confirmation > /tmp/loom-confirmation.jsonl
node scripts/score-confirmation.mjs /tmp/loom-confirmation.jsonl
```

## Vectorize comparison

Keep local filter-first search. In two synthetic runs, adding a remote candidate index gave no hybrid recall gain. The small corpus fits entirely inside a single result page. A separate [larger test](#filtered-archive) shows how a bounded shortlist can lose every eligible passage.

With Ollama serving `all-minilm` locally, run `npm run bench:vectorize` for the D1 scan and an exhaustive float32 cosine control. Both use disposable Miniflare data. To include Cloudflare, set `CLOUDFLARE_ACCOUNT_ID` and a temporary `CLOUDFLARE_API_TOKEN` with [Vectorize Write](https://developers.cloudflare.com/api/vectorize/methods/create/) and run `npm run bench:vectorize -- --remote`. The live option creates a random index and incurs [Vectorize usage](https://developers.cloudflare.com/vectorize/platform/pricing/). Only synthetic passage IDs, passage vectors and query vectors go to the index. Never substitute personal embeddings.

Each run stores 13 vectors of 384 dimensions including one obsolete revision, then issues 44 queries. The client waits for the [upsert mutation](https://developers.cloudflare.com/api/vectorize/methods/info/), checks the count and requests up to [100 IDs and scores](https://developers.cloudflare.com/vectorize/platform/limits/) without metadata or values. The same 0.5 cutoff and D1 visibility checks apply before fusion. D1 supplies the text and checks the model, revision and filters. The script deletes its confirmed index in `finally` and verifies removal. After an interruption or an ambiguous create response, check for the run's `loom-eval-` index before revoking the token.

The [two runs and tool versions](benchmarks/vectorize.txt) used identical cached query vectors across paths within each run. Each recall is the mean over nine answerable questions. Each p50 covers 11 sequential queries including two unsupported questions. These timings exclude query embedding. Local D1 uses Miniflare. The remote path includes REST from the test machine and a local D1 check. These are client measurements, unsuitable for predicting Worker binding latency.

| Run | Mode | Filters | D1 recall@5 | Vectorize recall@5 | D1 p50 (ms/query) | Vectorize p50 (ms/query) |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | Semantic | None | 0.778 | 0.667 | 5.00 | 334.15 |
| 1 | Semantic | Entity or time | 0.778 | 0.778 | 4.80 | 336.02 |
| 1 | Hybrid | None | 0.833 | 0.833 | 6.03 | 348.92 |
| 1 | Hybrid | Entity or time | 0.889 | 0.889 | 6.11 | 345.53 |
| 2 | Semantic | None | 0.778 | 0.778 | 5.51 | 330.12 |
| 2 | Semantic | Entity or time | 0.778 | 0.778 | 4.80 | 325.63 |
| 2 | Hybrid | None | 0.833 | 0.833 | 6.53 | 323.82 |
| 2 | Hybrid | Entity or time | 0.889 | 0.889 | 6.24 | 323.58 |

The float32 control matched D1 recall throughout. The first remote semantic pass missed the corrected venue once. Only questions 8 and 9 receive filters, so the later venue hit cannot be attributed to filtering. Run 2 returned 13 distinct candidates on all 44 queries. Neither run exposed the obsolete venue. Hybrid returned a hit on one of two unsupported questions. Semantic returned none.

Local embedding and both D1 indexing batches took 349.30 ms in run 1 and 362.99 ms in run 2. The additional Vectorize upload through observed mutation processing took 71.12 s and 39.57 s respectively for 13 precomputed vectors, including polling at roughly one-second intervals. Index creation and deletion are outside both measurements.

## Filtered archive

Run `npm run build:service` and then `node --test --test-concurrency=1 test/archive-native.mjs test/archive-worker.test.mjs`. Both suites also run in CI. The fixture uses two-dimensional test vectors to isolate filter placement. It has eight notes including one superseded revision and 1,024 WhatsApp messages that rank above every eligible passage. Each filter selects five relevant sources.

| Filter | Local semantic recall@5 | Global top 100 semantic recall@5 | Local hybrid recall@5 | Global top 100 hybrid recall@5 |
| --- | ---: | ---: | ---: | ---: |
| Entity alias | 1.00 | 0.00 | 1.00 | 0.60 |
| Time overlap | 1.00 | 0.00 | 1.00 | 0.60 |
| Historical revision | 1.00 | 0.00 | 1.00 | 0.60 |

Zig and the Worker matched on all three filters. Each row uses one query without lexical matches, one with three lexical matches and one unsupported query. Every path returned zero unsupported hits and zero stale hits. The global control ranks all vectors locally and takes 100 before applying filters. It demonstrates a cutoff even with perfect nearest-neighbour ranking. The separate boundary test in `test/vectorize-saturation.test.mjs` finds the last eligible hit at rank 100 and loses it at 101. The [latency diagnostics](benchmarks/vectorize.txt) have just three samples per filter.

## Older passages

The scale test places the strongest semantic match before 639 newer, weaker matches. All 640 passages clear the cosine threshold. None contains the query term. The test checks the global winner, newest-first ordering on ties, an entity filter and the effect of superseding the winner on current and historical search.

Search scans matching D1 rows for the selected model in descending passage ID order, 128 vectors per request. It carries the 50 best IDs and scores between pages and checks visibility again when fetching their text. Each query still reads every eligible vector. The scan spans multiple D1 requests without a shared snapshot, so an import during search may appear only on the next query. If a page fails, keyword search remains available and `semantic` reports `unavailable`.

A local comparison used the scale fixture with 768-dimensional vectors. The query and winning vector used `sin(i)` and each distractor used `sin(i) + cos(i)` for coordinates 0 through 767. The two implementations shared the same 640 indexed passages in Miniflare. The old limit excluded the winning passage.

| Metric | Before (fccea45) | Paged |
| --- | ---: | ---: |
| Expected passage at rank 1 (queries out of 20) | 0 | 20 |
| Median search latency (ms/query) | 14.25 | 16.93 |
| p95 search latency (ms/query) | 16.18 | 18.31 |

The run used an Apple M5 Pro, Node 26.13.1, Miniflare 5.20261217.1 and workerd 1.20261217.1. Four sequential blocks ran in before, paged, paged, before order. Each block discarded three warmups and timed ten local `POST /search` calls with `limit=3` and an intercepted embedding response. The timings include D1 reads and JSON decoding. They exclude real model inference and cloud latency. Larger archives may need a separate vector index to bound query time.

## Packed Worker embeddings

New index entries store little-endian Float64 values in base64 text with a `f64:` prefix. The Worker reads existing JSON arrays alongside packed entries. No rebuild or migration is required. Older JSON entries retain their original size until the model is reindexed. Malformed cached vectors and dimension mismatches are skipped. Backups continue to omit embeddings.

On this Miniflare version a 768-dimensional D1 BLOB arrived as an array of 6,144 separate bytes. Rebuilding a typed array from that representation slowed local search. The Worker therefore uses text for transport. The [native SQLite experiment](native.md) can read packed BLOBs directly.

| Metric for 640 passages | JSON (60165fc) | Packed text |
| --- | ---: | ---: |
| p50 search latency (ms/query) | 16.69 | 10.51 |
| p95 search latency (ms/query) | 17.81 | 12.06 |
| Stored embedding payload (bytes) | 9,580,908 | 5,245,440 |

The median speedup was 1.59×. Payload size fell by 45.25% on this fixture. These byte counts exclude SQLite pages, full text, source records and originals. Short JSON vectors with many zeros can take less space than packed values.

The comparison reused the 640-passage scale fixture and machine above, with the same 768-dimensional winner and distractor vectors. The Worker ran JSON, packed, packed and JSON in sequence. Each block cleared only the disposable fixture's embedding cache and indexed 40 batches of 16 through `POST /tick`. The benchmark discarded three warmups and measured ten calls to `POST /search` for “cycling” with a limit of three. It compared all returned hits and checked the internal top 50 separately outside the timed requests. Each side had 20 measured requests. Embedding responses were synthetic. This measures the local Worker route, including D1 transport and decoding. It excludes live inference and network latency.

Run `node --test test/vectors.test.mjs test/scale.test.mjs` for mixed-format and visibility regressions.

## Broad source filters

A kind filter can lead SQLite to start from matching sources, gather their passages and sort by descending passage ID. That works well for a few passages. On a broad filter, repeating the sort for every page made a common WhatsApp query much slower. The Worker now lets SQLite choose the first page and drives later pages from passage IDs in descending order. It keeps the same model, time, alias and visibility conditions.

A focused comparison used the [full search fixture](search-backends.md) with 4,096 passages, 768 dimensions, Node 26.13.1 and Miniflare 5.20261217.1 on Apple M5 Pro. Each variant ran two warmups and 20 sequential requests per query. The ordinary join baseline corresponds to `14dcb4c`. All 16 response bodies matched. The broad query returned the same ordered 4,085 candidate IDs across 32 semantic pages.

| Metric | Ordinary join | Passage first on every page | Passage first after page one |
| --- | ---: | ---: | ---: |
| WhatsApp p50 (ms/query) | 361.1 | 49.6 | 67.3 |
| WhatsApp p95 (ms/query) | 374.8 | 51.8 | 72.1 |
| Document p50 (ms/query) | 1.6 | 6.8 | 1.3 |
| Document p95 (ms/query) | 2.0 | 7.3 | 1.6 |
| D1 rows read across WhatsApp vector pages | 198,144 | 8,191 | 16,111 |

The chosen plan cut broad-query p95 by a factor of 5.20 and reduced D1 vector rows read by 91.9%. It retained the seven-row lookup on the selective document filter. A sparse filter that still fills a whole page may scan many unrelated rows on subsequent pages. These timings cover the focused Miniflare comparison. The separate HTTP benchmark mixes all 16 queries.
