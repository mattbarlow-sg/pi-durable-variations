# Historical inspection and forks with `pi-freehand`

The main FreeHand CLI and [TypeScript `NativeHost`](library.md) use Pi Durable 1.10.0 native sessions. `init` requires a new or empty directory; there is no importer, reader or write mode for pre-native FreeHand sessions. Without `--base-url`, select a model from the registered provider catalog (e.g. `openai/<id>` or `anthropic/<id>`). Provider credentials should only be configured for intended inference. `--base-url` is an **optional loopback test transport** using the OpenAI Responses adapter and dummy authentication, not a remote proxy setting. Neither passive inspection nor fork creation generates a model response.

## Try it

Build once with `npm ci && npm run build`. For a credential-free example, point `LOCAL_RESPONSES_URL` at your scripted local endpoint (`http://127.0.0.1:PORT/v1`). Commands print JSON. The sequence below uses `jq` only to carry IDs between commands. The first scripted response should be a final answer for this short example; see the CLI integration tests for an editing tool round.

```sh
set -eu
tmp=$(mktemp -d)
work="$tmp/workspace"
mkdir "$work"
session="$tmp/session"
native() { node dist/cli.js "$@" --session "$session"; }
root=$(native init --workspace "$work" --model openai/gpt-6-sol \
  --base-url "$LOCAL_RESPONSES_URL" | jq -r .conversationId)
native input --conversation "$root" --request-id original --prompt 'Inspect this project.'
native inspect
native transcript --conversation "$root"
at=$(native transcript --conversation "$root" | jq -r '.entries | map(select(.kind == "pi.assistant")) | last.id')
native context --conversation "$root" --at "$at"
child=$(native fork --conversation "$root" --at "$at" | jq -r .conversationId)
native continue --conversation "$child" --request-id try-continue
native input --conversation "$child" --request-id followup --prompt 'Describe this branch.'
native resume --conversation "$child" --request-id followup
```

- **`inspect`, `transcript`, `context`, `entries`, `window`** do not run the scheduler. `inspect` lists native conversations and their parent/fork points. `transcript` returns the selected conversation's fork-visible raw entries (optionally through `--at ENTRY`); `context` returns native effective model messages at the selected visible entry or current head. Ancestor entries are selectable only within the inherited prefix; an entry from a sibling or later parent is an error. Inspection opens the source SQLite database read-only and backs it up to a private temporary database before attaching a read-only Pi harness. Pi's pinned SQLite storage constructor invokes schema initialization; taking a SQLite online backup lets us use its public APIs without running initialization on the source, including when there is a WAL. This costs time and temporary disk proportional to session size.
- **`fork`** creates a conversation at an immutable entry without submitting or generating. A result entry before an edit and the edit entry itself are different fork points. Forks inherit history, not live tasks, pending submissions or an environment snapshot. A fork's own `transcript.json` is written at its first request.
- **`input`, `continue`, `pending`, `resume`** address one conversation. Use a new `--request-id` for new work; the same input with the same ID is the same request. `input` during a running turn queues the message, and the model gets it with its next call. `pending` shows work that has not ended, such as a turn a closed session left running; opening the session lets it go on. `resume` waits for it, by `--request-id` or, without one, the newest. `continue` goes on from the context as it is; after a finished turn that context ends with the status line, so the model is asked again.

### Edit working memory from Bash

The file is `$FREEHAND_SESSION/transcript.json`. For example, replace everything before the last four items with a summary:

```sh
node --input-type=commonjs <<'JS'
const fs = require('node:fs');
const path = process.env.FREEHAND_SESSION + '/transcript.json';
const doc = JSON.parse(fs.readFileSync(path, 'utf8'));
doc.items = [
  { role: 'user', content: 'Summary so far: the SQLite fixture is local; tests pass.' },
  ...doc.items.slice(-4),
];
fs.writeFileSync(path, JSON.stringify(doc));
JS
```

When the command returns, the file is taken and the model is told: `[harness] loaded your edited transcript.json (12 -> 5 items; the 2 items of the current turn were appended after them).` See [the transcript file](native-edit-compiler.md) for the format. A person can edit the file between turns the same way; it is taken before their next message.

### Inspect a historical view, page entries, or initialize a fork

`context --conversation ID [--at ENTRY]` returns the selected conversation ID and Pi's `ContextView`: the applicable `head` (omitted from JSON if absent), raw active `entries`, one effective message array in `contributions` per entry, and the ordered model `messages`. A dropped or replaced contribution does not rewrite the entry's original `model` payload. Use `transcript` for all raw visible records, including those outside the active context.

`entries` reads **one native page**, newest first by default. `--min-entry` / `--max-entry` are inclusive numeric bounds on this branch's visible rows, not entry selectors. Pass the opaque JSON `next` as `--cursor` on the next call with the same conversation and filters. An absent `next` ends the scan. Unlike a single historical query, multiple fresh CLI opens do not freeze the entire database; use a fixed upper bound to exclude later appends.

```sh
page=$(native entries --conversation "$child" --order descending --limit 20)
printf '%s\n' "$page" | jq '.items'
if cursor=$(printf '%s\n' "$page" | jq -ec '.next // empty'); then
  native entries --conversation "$child" --limit 20 --cursor "$cursor"
fi
native fork --conversation "$root" --at "$at" --instructions 'Review only this branch.' --max-turns 3
```

For trusted host callers `host.fork(parent, at, {ownership, agent, init})` uses Pi's creation transaction: copy the historical state, apply `agent`, then call `init(tx, childId)`. Throwing aborts the fork. The CLI exposes data-only `--instructions`, `--model provider/<catalog-id>` and `--max-turns`. It does not load callbacks or init scripts. Child sessions use the session’s model registry. Automatic compaction remains disabled. Forks do not start generation. Supplying a value outside FreeHand's supported runtime policies does not opt out of its dispatch guard.

### Watch a live writer, or inspect one window

For a one-time view from a separate process, use `native window --conversation "$child" --min 2 --max 3`. The JSON includes `conversation`, `entries`, mounted built-in `docs`, and `before` if older records precede the window. To reconnect, pass `--from N` with the last seen entry ID plus one. `from` is inclusive; if too many entries accumulated, Pi returns the newest `min` entries. Backfill missing rows with `entries`; IDs can have holes. There is **no CLI subscription**. Each invocation reads one consistent persisted snapshot. An already-open snapshot host stays fixed. SQLite may maintain transient `-shm` / `-wal` sidecar files; passive inspection does not import branch edits or change committed rows.

For live updates attach to the **existing writer**. Pi's watch sees commits as they are adopted by its harness, including changes to mounted documents without new entries. If the listener falls behind, Pi can fold updates into the next frame. A read-only host refuses a live `watch()` rather than presenting a frozen backup as a subscription.

```js
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// host: the NativeHost already driving this session; id: the selected conversation.
const transcript = await host.transcriptRenderer(id, { pageSize: 20 });
async function accept(value, ctx) {
  let view = transcript.merge(value);
  let gap;
  while ((gap = view.items.find(item => item.kind === 'gap'))) {
    view = await transcript.fillGap(gap, ctx);
  }
  // Render view.items and view.docs. For an `earlier` item call loadEarlier(ctx).
}
async function attach() {
  const watch = await host.watch(id, { ...transcript.resume, min: 20, max: 40 });
  await accept(watch.value, BACKGROUND_CONTEXT); // also handle a gap on initial reconnect
  watch.start(async (frame, ctx) => {
    if (frame.kind === 'value') await accept(frame.value, ctx);
  });
  return watch;
}
const watch = await attach();
// ... drive the conversation or await client disconnect ...
await watch.stop(); // reuse attach() and the same renderer to resume this conversation
```

See the [live and reconnect comparison](../tests/parity-reads.test.mjs) for gap filling on the initial reconnect value and explicit cancellation. The [process-level CLI test](../tests/native-cli-loopback.test.mjs) reads a window while a local provider response is held, then reads the completed answer via a new snapshot; neither read makes a provider request.

### Change the current head or agent configuration

```sh
native reset --conversation "$child" --handoff 'Continue from this note.'
native configure --conversation "$child" --instructions 'Check the failing test first.'
native compact --conversation "$root" --instructions 'Retain decisions and unresolved tests.'
```

These controls require an idle conversation: wait for a running turn or interrupt it. A file edited between turns is taken first, and the file is written again afterwards. `reset` starts a native head with optional user handoff; `configure` changes instructions and/or `--model provider/<catalog-id>`.

`compact` explicitly asks Pi to select and summarize a prefix. A short history may have nothing to summarize. For a small scripted fixture, pass `--keep-recent-tokens 1` at initialization. Without being asked, a summary is made only as the last resort, when the context no longer fits the model's window. Reset and summary markers stay in the raw transcript.

To reproduce the credential-free host/CLI checks, run `npx vitest run tests/native-cli-loopback.test.mjs tests/native-host-resume.test.ts tests/native-parity.test.ts tests/native-host-format.test.ts`. The tests supply their own scripted HTTP server, so no separate endpoint is needed.

## Images, usage and recovery

FreeHand initializes its own native-format manifest and SQLite database. Use a fresh directory rather than rewriting an earlier manifest.

- To show the model an image, add an image part to a user item of the file, as the prompt says: `{"type":"image","mimeType":"image/png","data":"<base64>"}`. If the API rejects it, every image is removed and the model is told.
- [Usage](native-branch-meter.md) is local to each conversation. A child sees the status lines at its fork point; its own first line is turn 1.
- [A failed model call](native-provider-recovery.md) is handled in upstream's order: retried, compacted for, or repaired by undoing the edit, the images or the reasoning the API rejected.

Reproduce with `npx vitest run tests/native-parity.test.ts tests/native-edit-writer.test.ts tests/upstream.test.ts`. All use temporary sessions and local fixtures.
