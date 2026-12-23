# Local inference on Apple Silicon

Keep model choice explicit. Qwen3.5 9B on oMLX produced a 1.42× speedup at median turn latency over the Ollama configuration on this Mac. It also answered one question it should have withheld. Adding semantic retrieval had a larger effect on coverage than switching chat runtimes.

## Same keyword hits, different local servers

Five rounds per server used the same 8 answerable questions and 6 controls each time. The top five source keys matched in order on every question across both configurations. Keyword search missed the evidence for questions 5 and 6 on every run. A correct answer must cite the expected version and quote the requested fact.

| Qwen3.5 9B | Ollama 0.40.25 | oMLX 0.8.9 |
| --- | ---: | ---: |
| Correct cited answers / 40 answerable | 28 | 29 |
| Wrong answers / 40 answerable | 0 | 0 |
| Withheld / 40 answerable | 12 | 11 |
| Valid abstentions / 30 controls | 24 | 25 |
| Invalid output withheld / 30 controls | 6 | 4 |
| Answers / 30 controls | 0 | 1 |
| Median (ms/turn with hits) | 1,810 | 1,277 |
| p95 (ms/turn with hits) | 2,873 | 2,126 |
| Median (ms/correct answer) | 1,843.5 | 1,499 |
| Peak sampled process footprint (GiB) | 3.64 | 7.04 |

Turn latency includes retrieval, any proposal and review, and saving. It excludes the extra lookup used to check hits. Median and nearest-rank p95 pool the 55 nonempty turns per configuration. Speedup is the ratio of pooled medians. Per-run medians ranged from 1.49 to 1.93 s on Ollama and 1.15 to 1.53 s on oMLX. The controls include a question about a coat's current location. The accepted reply ruled out the dry cleaner without establishing where the coat was. A correct quote alone cannot guarantee a direct answer.

## Jina text retrieval

With the same Qwen3.5 9B oMLX server and Jina Omni Nano loaded, three rounds of hybrid search found the expected source for all 24 answerable trials. The [model card](https://huggingface.co/jinaai/jina-embeddings-v5-omni-nano-retrieval-mlx) specifies different prefixes for queries and documents. Without them a [preliminary run](benchmarks/jina-prefix.jsonl) (`role: false`) found only 6 of 8 expected sources. Adding `Query: ` and `Document: ` (`role: true`) brought both missed sources into the top five. Only the exact checkpoint name triggers these prefixes.

| Three rounds | Keywords | Keywords with Jina |
| --- | ---: | ---: |
| Correct cited answers / 24 answerable | 18 | 22 |
| Wrong answers / 24 answerable | 0 | 0 |
| Withheld / 24 answerable | 6 | 2 |
| Valid abstentions / 18 controls | 13 | 14 |
| Invalid output withheld / 18 controls | 4 | 4 |
| Answers / 18 controls | 1 | 0 |

These were separate, consecutive runs with both models resident. The retrieved evidence and number of model calls changed. The fixture is small and repeated. It cannot establish a general quality advantage. The hybrid path used 768-dimensional text vectors and no media.

## Larger checkpoints

One keyword round each with the same ordered hits and [oMLX 0.8.9](https://github.com/jundot/omlx/releases/tag/v0.8.9) in balanced mode.

| Single run | Qwen3.8 27B | Qwen4 35B A3B |
| --- | ---: | ---: |
| Correct cited answers / 8 answerable | 5 | 6 |
| Wrong answers / 8 answerable | 0 | 0 |
| Withheld / 8 answerable | 3 | 2 |
| Valid abstentions / 6 controls | 4 | 2 |
| Invalid output withheld / 6 controls | 1 | 0 |
| Answers / 6 controls | 1 | 4 |
| Median (ms/turn with hits, 11 turns) | 3,601 | 910 |
| Peak sampled process footprint (GiB) | 16.39 | 20.58 |

Both checkpoints gave the incomplete coat answer. On three other controls Qwen4 correctly described missing information but returned it as an answer. The scorer requires Loom's structured abstention and counts all four as failures. None of the trials used stale evidence.

oMLX automatically memory-mapped Qwen4's PLE table from SSD to stay under its memory ceiling. The [Layr-Labs engine](https://github.com/Layr-Labs/mlxfast-qwen4-35b-a3b-engine) targets a 128 GB M5 Max with a different checkpoint (`Qwen4-35B-A3B-oQ4e-mtp`) and measures token processing in Swift. We didn't run it. These timings measure Loom over HTTP on one Mac without a helper GPU.

## Does the quotation answer the question?

Keep the current reviewer. The [candidate from the Qwen4 experiment](https://github.com/paulbalaji/loom/issues/78) helped Qwen3.5 slightly but accepted more incomplete replies on Gemma. It lost six previously accepted correct replies on Gemma and recovered five. For example, the candidate rejected a valid denial about a tram pass in all three rounds.

| Three rounds | Qwen3.5 9B current | Qwen3.5 9B candidate | Gemma 4 E4B current | Gemma 4 E4B candidate |
| --- | ---: | ---: | ---: | ---: |
| Correct accepts / 36 complete | 33 | 35 | 30 | 29 |
| Rejected / 36 complete | 3 | 1 | 0 | 6 |
| Invalid / 36 complete | 0 | 0 | 6 | 1 |
| Incorrect accepts / 36 incomplete | 9 | 8 | 13 | 15 |
| Rejected / 36 incomplete | 27 | 28 | 10 | 15 |
| Invalid / 36 incomplete | 0 | 0 | 13 | 6 |

The [12 new pairs](../test/answer-completeness.mjs) hold the answer and evidence constant. Only the question changes. For example, a booking for eight tables establishes the number of tables but leaves the seat count unknown. The [harness](../scripts/bench-completeness.mjs) runs both reviewers on identical inputs without giving them the labels. It alternates order by pair and round. Invalid verdicts count separately from deliberate rejections. All 288 requests completed. These [paired decisions](benchmarks/completeness.jsonl) measure review in isolation on repeated synthetic cases. They cannot predict how often retrieval or generation supplies an incomplete draft.

To repeat the trial, warm each model separately on the oMLX setup below. Use the Qwen3.5 checkpoint listed below and `mlx-community/gemma-4-E4B-it-4bit` at `475b9088d29754a3379866cf5aeb6b41acd313c2`. The frozen cases and prompts are in commit `2f45e44`.

```sh
node scripts/bench-completeness.mjs omlx+Qwen3.5-9B-4bit
node scripts/bench-completeness.mjs omlx+gemma-4-E4B-it-4bit
```

## Reproduce the local runs

The [harness](../scripts/bench-local-model.mjs) uses the same [questions](../test/answer-fixture.mjs) and [scorer](../test/answer-metrics.mjs) as the answer evaluation. Each invocation creates a disposable Zig archive, replaces one record (after indexing in hybrid mode), warms up once, then issues 14 sequential native chat requests in separate threads. Every request checks its ordered search hits against a separate lookup. Hybrid runs require active embeddings. Stale inputs and stale citations fail the run. Transport failures stop the run and leave completed trial lines on stdout. Keep incomplete runs separate.

On Apple M5 Pro with 48 GiB unified memory, macOS 27.3, Zig 0.17.1 ReleaseSafe, SQLite 3.54.1 and Node 26.15.1, I ran the following from the repo root. Run with one local server loaded at a time. Warm up each server first with a short JSON completion. Use `OLLAMA_NO_CLOUD=1` with Ollama and `omlx serve --host 127.0.0.1 --port 8000 --headless --model-dir "$HOME/Models" --memory-guard balanced --no-cache --no-hf-cache` with local checkpoints. Downloads and startup are outside the timing window.

```sh
npm run build:service
node scripts/bench-local-model.mjs qwen3.5:9b-q4_K_M
node scripts/bench-local-model.mjs omlx+Qwen3.5-9B-4bit
node scripts/bench-local-model.mjs omlx+Qwen3.5-9B-4bit omlx+jina-embeddings-v5-omni-nano-retrieval-mlx
node scripts/bench-local-model.mjs omlx+Qwen3.8-27B-4bit
node scripts/bench-local-model.mjs omlx+Qwen4-35B-A3B-4bit
```

The main comparison ran oMLX twice, Ollama five times and oMLX three more times. Both use Qwen3.5 9B, with different quantizations, server defaults and caching. oMLX used the standard wheel without optional XGrammar, requested JSON and capped output at 800 tokens. Ollama used JSON mode without an explicit cap. Both disabled thinking. These results compare the two configurations on short queries. They cannot isolate runtime speed or predict long-context performance. Other apps remained open and downloads overlapped some early runs.

The memory row uses the largest summed macOS `proc_pid_rusage` v2 `ri_phys_footprint` value sampled every 200 ms during each harness process, including warmup. I sampled the server and its direct children, including the Ollama runner. Mapped weights, shared pages and Metal allocations can be accounted for differently. This measure excludes Loom itself and cannot establish total unified memory required.

Cold loads exceeded the native client's 20 s deadline on this Mac. In an earlier experiment with oMLX's `safe` memory guard, one 9B round completed and the next aborted after one question when the dynamic memory limit fell. Both are excluded from the comparisons.

[Raw synthetic trials](benchmarks/local-models.jsonl) contain one object per completed run. Use `compareO` and `compareM` for the server comparison, `balanced9` and `hybrid` for the Jina comparison, `dense1` and `moe1` for larger checkpoints and `mlx9a` for the exploratory safe run. Pool `questions[].ms` where `keys` is nonempty. The harness also reports per-run `chat.p50Ms` with scoring callback overhead. The separate memory samples are in bytes.

| Checkpoint | Revision or manifest SHA-256 |
| --- | --- |
| `qwen3.5:9b-q4_K_M` | `56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90` |
| `mlx-community/Qwen3.5-9B-4bit` | `8b2b98c00a6b4d291155e4890773ca8f769aee53` |
| `jinaai/jina-embeddings-v5-omni-nano-retrieval-mlx` | `022ebc84a0e9db47ed9e0979b42888a9b55af038` |
| `mlx-community/Qwen3.8-27B-4bit` | `b935172e4bb5dcd0543774a34748fb92422e3027` |
| `mlx-community/Qwen4-35B-A3B-4bit` | `8f55c0174eea7d6ee46ccaefdc1b59b219800209` |
