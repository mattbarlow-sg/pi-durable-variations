# FreeHand cutover verification

> **Historical.** This records the first native cutover. The checks it names were replaced when the library was brought to upstream parity; see [parity](freehand-parity.md).

The original switch verified below used Pi Durable **1.7.0**. The combined main-branch release retains the later **1.10.0** upgrade and uses the same loopback and paired comparison suite against that installed runtime. The check below resolves the installed command target from `package.json`, builds it, and launches it in fresh processes against one temporary SQLite session. It does not use a preview executable. Provider responses are scripted on `127.0.0.1`; the assertions inspect the HTTP requests, not just the CLI’s exit status.

## What the shipping command actually sends

In [`native-cli-loopback.test.mjs`](../tests/native-cli-loopback.test.mjs), the first input reaches the adapter unchanged. A Bash call edits that user item through the branch's `$FREEHAND_SESSION/transcript.json` file. The second request sends the replacement. The original `pi.user` record is unchanged. Forks immediately before and after the edit expose different versions of that item. The later child edits it again, then sends a second input. The parent’s file bytes and raw transcript do not change. `continue` on the earlier fork sends the **original** item and its outstanding tool result, with no extra user message. In total: six requests, none from inspection, fork, completed-request resume or retry. A separate test holds a writer mid-request and obtains two passive `window` snapshots across its answer without scheduling an extra request.

## Compared with stock Pi

The reference is the lockfile package, specifically `dist/harness/types.d.ts` (`Conversation`, `ConversationCreateOptions`, `ContextView`), `dist/types.d.ts` (`EntryQuery`), and `dist/harness/{view,transcript}.d.ts` (`ConversationWindow`, `ConversationTranscript`). The table maps transcript operations, not the entire task scheduler or extension SDK. Tests with stock-only writes use those writes to seed equivalent histories, **not** as substitutes for exercising the FreeHand operation under test.

| Pi operation | Shipping surface | Observable comparison |
|---|---|---|
| `context({at})`, `entries(query,limit,cursor)` | `context`, `transcript`, `entries` | [Read tests](../tests/parity-reads.test.mjs): full head, raw entries, contributions and messages; immutable multi-message source after replacement/omission; ascending/descending pages and inclusive bounds across ancestor-owned entries. A range bound need not be visible; an `--at` selector must be. |
| `fork(at,{ownership,agent,init})` | `NativeHost.fork`; CLI `fork` with data-only overrides | [Fork-state tests](../tests/parity-fork-state.test.ts): historical, current and fresh document policies, including nested forks at ancestor-owned entries. Child sees agent overrides before initialization; failed initialization creates no child. Task-owned fork records its owner. Off-branch selection fails. |
| Input / continue on an incomplete round | `input`, `continue`, branch-local `resume` | The original test forked after a call but before its result. Pi supplied the missing result on the wire without replaying the tool. The file gave it no editable reference. An adjacent real-result fork served as a positive control. See the [current compiler tests](../tests/native-edit-compiler.test.ts) for how Pi handles a missing result today. |
| `watch`, `ConversationTranscript` | Writer `watch` + `transcriptRenderer`; CLI `window` for one snapshot | [Read tests](../tests/parity-reads.test.mjs): mounted document changes, bounded rollover, disconnect, reconnect, gap filling and earlier-page backfill without sibling records. A read-only snapshot is not a live subscription. |
| `reset`, explicit `compact`, `configure` | Same-named commands | In the [original comparison](../experiments/native-parity/heads.md), the handoff and summary remained editable. The raw marker and historical views stayed intact. Prefix and suffix selection, effective model and positional system updates survived a fork or reopen. Overflow did not start automatic compaction in that version. |

**FreeHand policy:** editing uses versioned file references, not unrestricted transaction writes. A move Pi renders exactly is allowed; a result-only permutation Pi would reorder is rejected, leaving accepted history intact. See the [compiler cases](../tests/native-edit-compiler.test.ts). Controls operate at idle boundaries; the CLI does not expose trusted callbacks, arbitrary task management, or a migration path. These checks establish the listed behaviors, not byte-for-byte equality of FreeHand-specific meter records or verification against a live model.

## Verification

For the current CLI and native behavior, run these checks from the repository root. The [scheduler fixtures](../experiments/native-scheduler/README.md) used at cutover depended on a request guard that has since been removed.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npx vitest run tests/native-cli-loopback.test.mjs tests/parity-*.test.*
npx vitest run tests/native-*.test.*
```

At the switch, both binary flows and all 11 paired cases passed; all 53 native cases passed, including those same two binary flows. Both scheduler scripts passed: missing, failed, stale and wrong-branch approvals sent no post-tool request; restarting after a committed edit produced one tool effect and one edit, with fresh approval. Testing the npm-style bin symlink separately exposed a silent no-op on `--help` at that commit. The regression now checks for the command list, not just a zero exit status. These switch-point results are separate from the final integration checks (`npm run check`); no live inference or benchmark was run.
