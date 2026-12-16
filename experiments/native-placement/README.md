# Moving and inserting messages in Pi Durable

In the [placement probe](probe.mjs), moving an entire tool round preserves its order. Swapping just the two results while leaving the calls in place gives a different outcome. The stored edit retains the requested result order `b, a`, but Pi renders results in call order `a, b`.

## Run the current probe

From the repository root with Node.js 22.19.0 or newer, run

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node experiments/native-placement/probe.mjs
```

With Pi Durable 1.10.0 and Node 26.13.1 the probe returned `pass: true` and `providerCalls: 0`. A pass requires both the successful edits below and the expected mismatch on the disposable fork. The probe uses temporary SQLite storage with no scheduler, tool execution or inference.

For the swapped results, the probe serializes, parses and normalizes a transcript using the [current compiler](../../src/freehand/native-edit-compiler.ts). It checks that normalization preserves the requested order. It then constructs a native edit directly from known entries and slots, checks the stored contribution and compares it with the messages returned by `context({at})`. The probe does not exercise the compiler’s choice of entries or a real provider. See the [compiler tests](../../tests/native-edit-compiler.test.ts) for automatic placement.

## Positive observations

The fixture gives two identical user messages (including timestamp) different entry/slot references. A complete two-call round is moved before both, the duplicates exchange source positions and a new user message goes between them. A replacement anchors the affected block; omissions displace existing contributions; the right sibling stays in its source entry and the newer unexported suffix stays last. The script checks exact native message arrays, not counts or role strings. A second edit at a fresh effective slot changes the duplicate originally on the right. A child forked at the first edit then changes the *other* duplicate without changing the parent. Raw source records remain deeply equal in both histories. Message text matching cannot distinguish the two source identities; provenance here comes from the explicit input references and the emitted correspondence, not inference from duplicate bytes.

## Original experiment with Pi Durable 1.7.0

Two runs on Node 26.15.0 passed on independent temporary SQLite databases with zero faux provider calls. The original probe used FreeHand v1’s `validateEdit`. It accepted `[assistant(calls a,b), result(b), result(a)]` because both results matched pending calls. As in the current run, Pi stored the swap and rendered results in call order. In that release, `orderToolResults` in `dist/harness/context.js` iterated over the assistant’s calls, so changing the entry that anchored the replacement could not change the rendered order.

The original recommendation was to reject result permutations that Pi could not render exactly and keep the last accepted view. The [current host](../../docs/freehand-parity.md) lets Pi pair calls and results when it derives the model context.
