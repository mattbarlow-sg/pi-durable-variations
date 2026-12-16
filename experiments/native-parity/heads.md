# Reset, configuration and explicit compaction in the native preview

> **Historical.** These comparisons used Pi Durable 1.7.0. The preview tests and manual summary authorization code have since been removed. The [current parity tests](../../tests/native-parity.test.ts) cover reset, compaction and overflow handling in the current host.

## Original comparison

The three operations that failed in the first comparison passed in the updated preview. The paired tests seeded a temporary SQLite session and copied it **after close**. One arm used stock `Conversation` methods and native context edits. The other used the public preview CLI, including its file-based editing and guarded adapter. Both made requests only to a scripted loopback HTTP server. Each CLI operation reopened the session. The comparisons checked logical branch history and delivery.

| Operation | What the pairing verifies |
|---|---|
| Reset with handoff | No adapter call for reset. The new head is the reset marker itself and shows only the handoff. Input after a file edit sends the revised handoff. Forking at the marker retains the original handoff; forking before shows the old prefix. The marker and past views remain unchanged. |
| Manual compaction | With `keepRecentTokens: 1` and a nonempty prefix, exactly one explicit summary request includes the supplied focus. Pi places `pi.compaction` with reason `manual` and the retained entry as its head. The summary can be revised and dispatched after reopen without changing the raw marker, earlier views or forks. |
| Configuration | Model-only and model-plus-instruction changes persist. After an instruction change the next input sees the positional system update. A file cannot forge that content. It can still edit ordinary items, and later requests use the selected model. Forks from entries before and after the change dispatch with the corresponding configuration. |
| No automatic compaction | Even a context-overflow response ends the run without retrying with a summary. The test checks the terminal result, adapter request count and absence of `pi.compaction`. |

## How the preview handled transitions

- The host reconciled the current branch's pending edit before invoking Pi. Reset and compaction published a new file bound to the placed head. The preview rejected a pre-transition envelope without sending a request or changing the transcript. A writer test simulated interruption after native reset placement. The writer refreshed unchanged prior bytes and kept changed bytes intact for inspection.
- The compiler issued refs only to effective user contributions of known reset and summary markers. Protected system positions separated editable regions. Pi owned the transcript projection, including the system baseline after a head change.
- The preview authorized one manual summary at a time. It bound Pi's chosen prefix and prompt framing to an explicitly requested native task, branch, invocation signal, model and provider session. An unsolicited task, modified payload or inappropriate options failed before the adapter. The pinned stock task chose the cut and placed the summary. Generation requests still needed ordinary per-request approval and round receipts.

## Limits

Controls operate at idle branch boundaries; they do not queue behind a running edit. Authorization is process-local: a process loss is not permission to send another summary on recovery. Control operations have no idempotency key. Inspect the transcript before retrying after an interruption. Only loopback catalog models and the pinned native request format were tested. Full historical view details, bounded reads, fork options and resumable watches remain separate work. Automatic summarization, release activation and benchmarks were not enabled.
