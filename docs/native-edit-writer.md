# Keeping the file and the history in step

`Transcript` in `src/freehand/native-edit-writer.ts` does, on Pi's records, the four things upstream FreeHand's loop does around every model call: take the file back when it changed, tell the model the harness's notes, add the status line, and write the file. `src/freehand/native-scheduler.ts` calls it from Pi's generation hooks at upstream's moments:

| Moment | Hook | Upstream |
| --- | --- | --- |
| before a request | `beforeRequest` | the top of `run_turn` |
| after a round's tools | a task from `afterTools` | the end of `run_turn`'s loop |
| after the final answer | a task from `afterRun` | the same, for the last turn |
| after every answer | `afterResponse` | `edited_pending = False`, or the error branches |

What it keeps is one small document per conversation (`pi-freehand.native-transcript`): the entry the file shows, the file's hash, the notes owed, the turn count and the clock, the first edit no answer has accepted yet, and the last model error. A fork starts with an empty one.

## Nothing refuses work

No step checks that an earlier step ran. Each one looks at what is there and does what is missing:

- A boundary that did not run (the person stopped the turn, the process stopped) is made up by the next request, which takes the file, tells the notes and writes the file again.
- The entries of a step and the note that a file write is owed are one commit. If the process stops before the write, the next step writes. If it stops after the write but before recording it, the next step sees that the file is its own and does not take it for an edit.
- A repeated end of a turn adds no second status line.
- A file that does not load is reported once, and then replaced by a good one.

`tests/native-edit-writer.test.ts` stops the writer at each of these points and checks the next step.

## Limits

One writer process per session, as before. The file is replaced in one rename, which is not a lock against a shell still writing to it; upstream has the same window. If a compaction or a reset replaced the context after the file was written, an edit of that file is not taken and the model is told.
