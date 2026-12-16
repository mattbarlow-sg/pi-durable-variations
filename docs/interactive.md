# Interactive Pi FreeHand

Use the same sessions as the [library](library.md) and [JSON CLI](native-host-cli.md). Run `pi-freehand interactive` in a trusted directory, or from a built checkout:

```sh
node dist/cli.js interactive --workspace "$PWD" --model openai/gpt-6-sol
```

Use a real terminal for both input and output. `interactive --help` works without one. The default model is `openai/gpt-6-sol`; `/model` also accepts an installed `anthropic/<id>`. Configure `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in the environment before launching. Never paste credentials into the conversation. Opening a fresh session needs no model request. Sending prompts, `/init`, `/review`, `!` and compaction can incur provider charges.

**There is no sandbox.** The agent runs Bash with your permissions and inherited environment. Use an isolated workspace and container or VM if needed. Interrupting a turn does not revert file writes or guarantee a request wasn't billed.

## Try a turn

Ask `What files are here?` and watch the command line above the input. Successful tools fold together; failed commands retain output details. Ctrl-O expands the recorded output. The footer shows the model, conversation number and, once available, native context and cost estimates. The transcript renders Markdown and marks context edits.

| Keys | Action |
| --- | --- |
| Enter, Ctrl-J or Alt-Enter | Send, or insert a newline with either modified key. Paste text using the terminal's paste command. |
| ↑ / ↓, Ctrl-R | Recall input or search this terminal's prompt history. While generating, Enter queues another prompt and ↑ on empty input takes the last one back. |
| `/`, `@`, Tab | Complete commands and workspace paths. `@` inserts a reference, not file contents. |
| Ctrl-G or Ctrl-X Ctrl-E | Edit the prompt in `$VISUAL`, `$EDITOR` or `vi`. Save and return, then Enter to send. |
| Ctrl-F, PgUp / PgDn, Alt-↑ / ↓, End | Find a rendered line, scroll, jump between prompts, return to the latest line. |
| Alt-P, Ctrl-L | Pick a model, redraw the terminal. Type to filter a picker, then arrows and Enter to select or Esc to dismiss. |
| Esc or Ctrl-C | Interrupt an active model turn or shell command and clear pending prompts. Esc Esc while idle clears the draft or opens rewind. |
| Ctrl-D | Quit; press twice while working. |

## Sessions and commands

By default each launch creates a fresh directory under `~/.pi-freehand/sessions/` (`PI_FREEHAND_HOME` changes the parent of `sessions/` and `bookmarks/`). The workspace defaults to the current directory. Use `--session DIR` to create a named directory or open an existing one, optionally with `--conversation ID` on reopen. `/status` prints both. Use creation flags `--model`, `--thinking`, `--max-turns`, `--keep-recent-tokens`, `--loop`, `--rlm-depth` and `--base-url` only on new sessions (`--loop rlm` is the [RLM loop](rlm.md)). The last option is the native local test adapter (`http://127.0.0.1:PORT/v1`), not a remote gateway.

- `/new` or `/clear` starts fresh. `/rename NAME` names the current bookmark. `/resume` chooses an interactive bookmark in this workspace. Only one writer can open a session at once. No migration of old conversations is required or performed.
- `/fork` or `/branch` selects a child of the current head. `/rewind` branches before a chosen user message. With no prior entry this starts fresh. **Branches share files**; neither operation rolls back the workspace.
- `/model [provider/id]`, `/thinking` (alias `/effort`) and `/theme auto|light|dark` use pickers when called without an argument. Auto uses terminal color reports when supported.
- `/context` previews effective messages. After a turn, `/context edit` opens the conversation's `transcript.json` in your editor ([format](native-edit-compiler.md)); it is taken before your next message. `/compact [instructions]` requests manual compaction. `/usage` reports branch token and cost totals.
- `/init` asks for an AGENTS.md; `/review` asks for a review. `/diff` shows tracked changes against Git HEAD. `!command` sends the command and output to the model; `!!command` displays the result locally without submitting it. These shell shortcuts keep the last 64,000 characters of output.
- `/copy [N|code]` copies a reply or fenced block via `pbcopy`, `wl-copy` or `xclip`. `/export [file]` writes the displayed native transcript as a new HTML file. Exports and session data may contain sensitive text. `/help` or `?` shows controls; `/quit` or `/exit` leaves.

## Differences from upstream FreeHand

This is a Pi TUI over native history, not a second Python runtime. Use the explicit `interactive` verb; bare invocation, the JSON `continue` and `resume` commands and the profile CLI are unchanged. Pi admits one foreground mutation per conversation: follow-ups wait for turn completion, not the next tool step. Cancellation targets admitted work; startup and session changes are not model turns. History search is local to the open editor. The session picker is workspace-scoped, and `/diff` is not a per-turn snapshot.

There is no file undo, direct clipboard image upload, Vim or mouse mode switch, or upstream login, MCP or skills manager. Use native environment credentials, and add an image as an image part of the [transcript file](native-edit-compiler.md).

## Verification

`npm run check` runs the typecheck, tests and build. `npx vitest run tests/interactive*` isolates the new coverage. Scripted local Responses streams exercise real Bash, queue recall, usage, interruption and continuation, session switching and forks. On Linux with util-linux `script`, the binary also runs in a pseudo-terminal for help, a complete prompt and exit. These tests do not access paid providers or validate a particular terminal emulator or clipboard.
