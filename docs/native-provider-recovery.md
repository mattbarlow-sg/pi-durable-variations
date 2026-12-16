# When a model call fails

This follows the error branches of upstream FreeHand's `run_turn`, in upstream's order (`Transcript.repair` in `src/freehand/native-edit-writer.ts`; the tests of an error are in `src/freehand/upstream.ts`).

1. **A passing failure** (a 5xx, a rate limit, a dropped connection) is retried by Pi, up to 4 times from 0.2 s.
2. **The context no longer fits.** Pi compacts once and makes the call again. This is the only time a summary is made without being asked for.
3. **The API rejects an edited transcript.** If an edit has been taken that no answer has accepted yet, and the service answers 400 (or a 422 or a stream error that names the content), the edit is undone and the model is told: `[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: …`. The turn the edit was made in is kept.
4. **The API rejects an image.** Every image is replaced by a short text and the model is told.
5. **The API rejects reasoning** it cannot verify, for example after a change of model. The reasoning parts are removed and the model is told.

After 3, 4 or 5 the call is made again in the same turn. Each repair must change something, so the same failure is not repaired twice. Each is a `pi-freehand.native-recovery` entry.

Anything else (a wrong key, an effort the model does not take) ends the turn with the error. The conversation stays usable: the next message is sent on the same branch. If a host does not continue after a repairable failure, the repair is made before the next request instead.
