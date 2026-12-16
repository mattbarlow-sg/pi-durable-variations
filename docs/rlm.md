# FreeHand with the RLM loop

`--loop rlm` runs FreeHand as a Recursive Language Model, after [Zhang, Kraska and Khattab, "Recursive Language Models"](https://arxiv.org/abs/2512.24601) (v3), in place of the ReAct loop upstream FreeHand has. It is the same host, session format and interfaces; only how the model acts is different.

```sh
root=$(node dist/cli.js init --session "$session" --workspace "$work" --model openai/gpt-6-sol --loop rlm | jq -er .conversationId)
node dist/cli.js input --session "$session" --conversation "$root" --request-id first-task --prompt "$(cat task.md)" | jq -r .final
```

In the library it is `create: { workspace, model, loop: 'rlm', rlmDepth? }`, in the terminal `pi-freehand interactive --loop rlm`, and in the benchmark the `rlm` profile. The loop is chosen when a session is made and holds for all of it. It needs `python3` (3.8 or newer) on `PATH`; set `PI_RLM_PYTHON` to use another interpreter, such as a virtual environment's. Code in the REPL runs with your permissions, **without an approval prompt**, in the workspace.

## What stays FreeHand

Everything the host does around a model call: the editable `transcript.json` (inside the REPL, `os.environ["FREEHAND_SESSION"] + "/transcript.json"`), the status line after every turn, the harness notes, the repair of a transcript the service refused, compaction as a last resort, forks, branch settings and usage. FreeHand's bash is the same tool with the same timeouts and logs.

## What the loop changes

| ReAct loop | RLM loop |
| --- | --- |
| The model's tool is `bash` | The model's one tool is `repl`, a Python REPL that lives as long as the conversation. |
| A message is sent to the model | A message is the REPL's `context` variable. The model is told its type, its total characters, the lengths of its chunks and its first 200 characters. |
| A command's output enters the context | `bash(command, timeout_s=120)` is a function of the REPL. It runs FreeHand's bash as a Pi tool call of its own and returns the output as a string, with `.exit_code`. Nothing of it is context unless the code prints it. |
| No sub-agents | `llm_query(prompt)`, `llm_query_batched(prompts)` and `rlm_query(context, query)` return a sub-agent's answer into a variable. |
| A tool result is cut in the middle at 40,000 characters | A call returns the first 20,000 characters of what it printed and the whole length; all of it is in a log under the session. |
| The last reply is the answer | The last reply is `FINAL(text)` or `FINAL_VAR(name)`: `str()` of a variable, which the model may never have read out. |

So an agent has two actions, and both are code: **work** (Python, with bash) and **delegation** (a sub-call).

The system prompt is upstream FreeHand's, with its "Tool: bash." replaced by the paper's REPL instructions (Appendix C, 1a and 1c) and its ending by the paper's `FINAL` options. The text is in [`src/rlm/prompt.ts`](../src/rlm/prompt.ts).

## Sub-agents and depth

A sub-agent is an agent like the root: the same prompt, a REPL of its own with the same functions, bash, a `transcript.json` of its own that it can edit, in the same workspace. Its `context` is the prompt (`llm_query`) or the Python value (`rlm_query`, pickled, never sent through a model) it was called with, and it does not see its parent's conversation. What it answers with `FINAL`/`FINAL_VAR` is the function's return value.

`--rlm-depth N` (default 1) is the levels of sub-agents below the root. An agent at the last level can still call `llm_query` and `rlm_query`: there a sub-call is one answer of the model without tools or system prompt, as the paper's is at its limit. With `--rlm-depth 0` the root's sub-calls are such plain calls, which is the paper's "depth 1" configuration.

Sub-calls use the session's model. A batch runs eight at once. A failed sub-call returns a string that starts with `Error:`.

## On Pi Durable

- A sub-call is a Pi conversation that the calling `repl` call owns. Stopping the parent stops it, the parent is busy until it ends, and its usage counts in the session's (and against a benchmark's request budget). `inspect` lists it.
- `bash()` is a nested Pi tool call: durable, logged under the conversation's `outputs/`, and stopped with its caller.
- A `repl` call is not replayed. After a crash the model gets Pi's `interrupted` result for it and decides what to do.
- The REPL is a process, so a restart loses it. After every call the variables that `pickle` accepts are saved under `SESSION/sessions/<conversation>/rlm/`, and imported modules are remembered by name. The first call after a restart starts a new process with them and tells the model which names it has again and which are lost (functions and classes defined in the REPL, open files and the like).
- A call that runs past `timeout_s` (default 120, not counting time spent waiting for sub-calls and bash) gets a `KeyboardInterrupt`. If that does not end it, the process and what it started are killed, and the next call starts from the saved variables.
- `FINAL_VAR` of a name that is not a variable is sent back to the model with the names there are, up to three times.
- A sub-agent's reply without `FINAL` or `FINAL_VAR` is not its answer: it is sent back with a note, up to three times in all. If the sub-agent still does not mark an answer, its caller gets an `Error:` string with the start of the last reply. The root's plain reply stands as its answer, and so does a plain model call's below the last level.

## The answer

`input`, `continue` and `resume` of the JSON CLI add `final` to a done turn's result. In the library, `host.final(conversationId, submission.answer)` gives it; asked again, also by a later process, it is the same. The interactive terminal shows the message you wrote, not what the model was told of it, and once a turn has ended the answer its reply stands for; `/copy` copies that answer. A call of the REPL is shown as Python (`>>>`, and "Python cell" in the short line) with the number of sub-agents it started, or of sub-calls with `--rlm-depth 0`; while a cell waits for them the screen says how many have ended. The transcript keeps the reply as the model wrote it, such as `FINAL_VAR(report)`.

## Limits

- A fork made by the host (`fork`) copies the history, not the REPL: the fork's REPL starts without the parent's variables or `context`.
- A sub-agent whose request the service refuses is not repaired and asked again as the root's is; its caller gets an `Error:` string.
- A message sent while a `repl` call runs becomes `context` when that call ends.
- Sub-calls use the same model as the root; the paper's GPT-5 runs used GPT-5-mini for them.
- The REPL is not a sandbox.

## Not yet measured

The tests drive the loop with a scripted model and a real Python process. No paid run has been made, so nothing here says how well a live model uses it.
