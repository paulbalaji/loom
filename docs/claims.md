# Review inferred claims

Claims are owner-submitted interpretations of individual passages. Each proposal names the extraction model. Loom records that identifier without calling a model or checking its output. Even approved claims stay out of source search, chat context and MCP. Contradictory claims can coexist.

Run `npm run setup` to apply migrations before starting Loom. Find the supporting passage with `npm run loom -- search telescope`. Replace `SOURCE_ID` and `ordinal` with the exact values from a hit.

```sh
npm run loom -- propose '{"source_id":"SOURCE_ID","ordinal":0,"text":"The telescope is in locker 24.","model":"example-v1","from":"2026-02-01T00:00:00Z"}'
npm run loom -- claims '{"status":"pending"}'
```

Read the returned `evidence` alongside the proposed text. Use the claim's `id` and current `revision` in exactly one review command. For example, if the source says locker 42, correct the proposed number.

```sh
npm run loom -- review '{"id":"CLAIM_ID","revision":1,"action":"correct","text":"The telescope is in locker 42.","from":"2026-02-01T00:00:00Z"}'
npm run loom -- claims '{"q":"telescope"}'
```

Use `"action":"approve"` to accept a pending proposal unchanged or `"action":"reject"` to reject a pending or approved statement. Both take only `id`, `revision` and `action`. A correction requires replacement text and a fresh validity interval. It appends an approved owner revision while retaining the original model and evidence link. A rejected claim requires an explicit correction before it can become approved. A stale review returns HTTP 409.

## Query history

The owner-only JSON endpoints are `POST /claims`, `POST /claims/review` and `POST /claims/search`. They accept the same objects as `propose`, `review` and `claims` respectively.

- Search returns the latest approved claims by default. To inspect another status, supply `pending` or `rejected`. Optional filters include `id`, `source_id`, a literal substring `q` (ASCII case-insensitive), and `limit` from 1 to 50.
- `from` (inclusive) and `until` (exclusive) describe when a claim applies. An omitted end stays open. Search returns overlapping intervals. Without these filters, results can include expired or future claims.
- `asOf` selects the source and claim revision visible at a particular time. To inspect an earlier proposal, use its `recorded_at` as `asOf` and specify `"status":"pending"`. Times use ISO 8601 with an explicit zone. The latest revision wins within the same millisecond.
- Replacing a source hides its earlier claims from current results. New evidence needs a new proposal. Forgetting a source deletes its entire claim history, including versions that were rejected.
