# The transcript file and what an edit becomes

`src/freehand/native-edit-compiler.ts` reads and writes `transcript.json` and turns a changed file into Pi Durable context edits. It follows upstream FreeHand's `load_transcript_if_edited`; see [parity](freehand-parity.md).

## The file

Each conversation has `sessions/<id>/transcript.json` in the session directory. Inside bash it is `$FREEHAND_SESSION/transcript.json`, and the system prompt names its full path.

```json
{
 "items": [
  { "role": "user", "content": "Find the bug.", "timestamp": 1 },
  { "role": "assistant", "content": [{ "type": "toolCall", "id": "call_1", "name": "bash", "arguments": { "command": "ls" } }], "…": "…" },
  { "role": "toolResult", "toolCallId": "call_1", "toolName": "bash", "content": [{ "type": "text", "text": "a.ts\n[exit 0, 0.0s]" }], "isError": false, "timestamp": 2 }
 ]
}
```

The items are the messages the model is sent, in order, without the system prompt. A bare list is read too. The file is written before every model call and after every turn.

## Editing it

If the file changes, the model's version is what gets sent next. Any item can be removed, shortened, reordered or added, in any role but `system`. There is no rule about which edits are allowed: the service the request goes to refuses a transcript it cannot take, and that refusal [puts the last accepted one back](native-provider-recovery.md).

Only a message that could not be sent at all is refused, with the reason in a note: a file that is not JSON, an item without a known `role`, a content part without a known `type`. Then the previous transcript is used and the file is written again.

A message written by hand needs little. These are whole items:

```json
{ "role": "user", "content": "Summary: the bug is in a.ts, line 3." }
{ "role": "assistant", "content": [{ "type": "text", "text": "Note to self: run the tests before answering." }] }
{ "role": "user", "content": [{ "type": "image", "mimeType": "image/png", "data": "<base64>" }] }
```

The missing fields (a time, and for an assistant message where it came from) are filled in.

## What an edit becomes

Pi's records are never rewritten. `renderTranscript(view).compile(next)` compares the changed items with the ones the file showed and returns `ContextEdit`s for the entries around each change: `omit` for an entry whose messages are all gone, `replace` for one whose messages changed. A new message goes into the entry of a message removed at that place, or else into a neighbor's. One `pi-freehand.native-edit` entry carries the edits, with what happened in its `data` (`outcome: "accepted"`, the item counts, a token estimate) for people and tools.

Because the edit is an entry, a fork from before it sees the old context and a fork after it sees the edit.

Items appended since the file was written (the call that made the edit, its result) are not in the file the model edited. They stay after the edited items, and the note says how many there were.

Pi puts each tool result behind its call and gives a call without a result an error result, for every context it derives. An edit cannot change that.
