import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { benchmark } from "../scripts/bench-answers.mjs";

for (const backend of ["zig", "worker"])
  test(
    backend + " isolates archives and separates hits from answers",
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "loom-answer-sentinel-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      t.mock.property(process, "env", {
        PATH: process.env.PATH,
        LOOM_NATIVE_DIR: dir,
        LOOM_DB: join(dir, "archive.sqlite"),
      });
      const local = globalThis.fetch;
      let embedded = 0,
        declined = 0;
      t.mock.method(globalThis, "fetch", (url, init) => {
        if (
          backend === "zig" &&
          /^http:\/\/127\.0\.0\.1:\d+\/(?:sources|search|embeddings)(?:\/pending)?$/.test(
            url,
          )
        )
          return local(url, init);
        const request = JSON.parse(init.body);
        if (url === "http://127.0.0.1:11434/api/embed") {
          assert.equal(request.model, "fixture-vector");
          embedded += request.input.length;
          // Every record matches, even for the unrelated question.
          return Response.json({ embeddings: request.input.map(() => [1, 0]) });
        }
        assert.equal(url, "http://127.0.0.1:11434/api/chat");
        assert.equal(request.model, "fixture-chat");
        const { history, evidence } = JSON.parse(
          request.messages.at(-1).content,
        );
        assert.deepEqual(history, []);
        assert.ok(
          evidence.length &&
            evidence.every((hit) => /^holdout-\d+$/.test(hit.title)),
        );
        declined++;
        return Response.json({ message: { content: "{}" } });
      });

      const lexical = await benchmark(backend);
      assert.deepEqual(lexical.retrievalMisses, [5, 6]);
      assert.equal(lexical.unsupported, 6);
      assert.equal(lexical.unsupportedHits, 5);
      assert.equal(lexical.generation, null);
      assert.equal(embedded + declined, 0);

      const active = await benchmark(backend, "fixture-vector", "fixture-chat");
      assert.equal(embedded, 10 + 14);
      assert.equal(declined, 14);
      assert.equal(active.unsupportedHits, 6);
      assert.equal(active.staleHits, 0);
      assert.equal(active.generation.correct, 0);
      assert.equal(active.generation.wrong, 0);
      assert.equal(active.generation.unsupportedAnswers, 0);
      assert.equal(active.generation.unsupportedAbstentions, 6);
      assert.equal(active.generation.answerableAbstentions, 8);
      assert.deepEqual(active.generation.invalidIds, []);
      assert.deepEqual(readdirSync(dir), []);
    },
  );
