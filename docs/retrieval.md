# Retrieval evaluation

From the repository root, run `npm ci` and then the focused suite.

```sh
node --test test/retrieval.test.mjs
```

The default run uses disposable Miniflare storage, synthetic notes and the real Worker search route. It needs no API keys, network access or local archive.

To add hybrid and semantic retrieval, set `LOOM_EVAL_MODEL` to the name of an installed local embedding model. For example, with Ollama running locally and `all-minilm` already installed, run the following command.

```sh
LOOM_EVAL_MODEL=all-minilm node --test test/retrieval.test.mjs
```

Only the evaluation worker forwards embedding requests to `http://127.0.0.1:11434/api/embed`. The run checks the number of passages indexed and fails on a fallback to keyword-only search. Hybrid retrieval uses the production ranking. For semantic-only retrieval the fixture clears its own disposable FTS index after the hybrid run. This keeps the same embeddings, model filter, visibility checks and cosine threshold.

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

Each timing covers one sequential pass. The reported p50 includes all 11 local HTTP requests, one per question, measured individually through Miniflare. Initial indexing time covers the first 12 passages in one tick, including any model startup, and excludes the correction. Record model version, host and runtime before comparing runs. These small fixtures exercise correctness and cannot establish production throughput or Vectorize costs.

Separate deterministic tests use fixed vectors to check numerical ranking and a 17-passage model change across two batches. They check that keyword search remains available and a query cannot use embeddings from the previous model. Those vectors do not contribute to reported recall.
