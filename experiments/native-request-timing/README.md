# Native request timing on Pi Durable 1.10.0

The [probe](probe.mjs) checks when a context edit becomes visible to Pi's model adapter. It uses Pi Durable directly. The original 1.7.0 experiment used a one-use request guard from an earlier FreeHand port. The current probe keeps that approval check local to the fixture. For the shipping FreeHand scheduler, see the [current parity tests](../../tests/native-parity.test.ts).

Each scenario starts with one request that elicits a tool call. A committed `afterTools` edit reached the next request. An edit appended *during* that request's `beforeRequest` hook changed the current head while the prepared request retained the earlier edit. When the probe withheld approval for a missing or unsuccessful receipt, no **post-tool** call reached either the model adapter or the HTTP server.

| Scenario (one submission each) | Prepared cutoffs (example entry IDs) | Calls entering adapter | Loopback HTTP calls (after tool) | Submission |
|---|---|---:|---:|---|
| Receipt and edit committed together | 11, 16 | 2 | 2 (1) | done |
| Missing boundary task and receipt | 11, 14 | 1 | 1 (0) | unanswered |
| Boundary task records failure and ends failed | 11, 16 | 1 | 1 (0) | unanswered |

## Reproduce

Run these commands from the repository root with Node.js 22.19.0 or newer.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node experiments/native-request-timing/probe.mjs
```

The probe checks the counts above and prints one JSON summary per scenario. Add `--capture` for the complete synthetic adapter message arrays and HTTP bodies. The Responses adapter uses dummy credentials and scripted SSE replies from a server on `127.0.0.1` at an ephemeral port.

## What was compared

The `noop` tool has no side effects. On success the boundary task replaces one seed entry's `ORIGINAL` contribution with `COMMITTED`, appending the receipt in the same transaction. On every prepared request the fixture rereads the native context at the generation checkpoint's cutoff. It finds the assistant and result entries in raw history and requires an accepted receipt identifying both. After Pi prepares the second request, the fixture appends a deliberately late replacement, `LATE`. The native head then contains `LATE`, while the adapter receives `COMMITTED`.

The fixture records a single approval in `beforeRequest`. The adapter tap consumes it and checks the provider, model, session ID and full message array before forwarding the call. For each actual adapter call the full message array must deeply equal a fresh historical context read at the corresponding cutoff. The probe independently checks the exact second HTTP `input`, including the tool definition, `COMMITTED`, submitted user input, function call, paired result and absence of a continuation ID. Both failure submissions reach the second request checkpoint, deny approval for the expected reason, and stop at the tap before entering the adapter.

## Limits

This exercises real Pi scheduling, extension hooks and provider conversion with in-memory storage. The receipt and approval rules belong to this experiment. Each scenario runs one conversation with a single tool round and reads a bounded history. The probe does not cover concurrent branches, crashes or restarts.
