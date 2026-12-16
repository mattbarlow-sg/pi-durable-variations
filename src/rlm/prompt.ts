/**
 * The system prompt of FreeHand with the RLM loop: upstream FreeHand's prompt (`upstream.ts`), whose "Tool: bash."
 * is replaced by the REPL instructions of "Recursive Language Models" (Zhang, Kraska and Khattab,
 * arXiv:2512.24601v3, Appendix C, prompts 1a and 1c; CC BY 4.0). FreeHand's paragraphs are upstream's words. The
 * paper's are changed where Pi's loop calls a tool and the paper's reads a fenced block, where the context's
 * size is told in a message (a session's system prompt does not change), and where the REPL has bash.
 */
import { IMAGE_PART, PROMPT } from '../freehand/upstream.js';
import type { ContextMeta } from './repl.js';

const example = (code: string) => `\`\`\`repl\n${code}\n\`\`\``;

const MAGIC = example(`chunk = context[:10000]
answer = llm_query(f"What is the magic number in the context? Here is the chunk: {chunk}")
print(answer)`);

const CHUNKS = example(`query = "A man became famous for his book \\"The Great Gatsby\\". How many jobs did he have?"
# Suppose our context is ~1M chars, and we want each sub-LLM query to be ~0.1M chars so we split it into 5 chunks
chunk_size = len(context) // 10
answers = []
for i in range(10):
    if i < 9:
        chunk_str = "\\n".join(context[i*chunk_size:(i+1)*chunk_size])
    else:
        chunk_str = "\\n".join(context[i*chunk_size:])
    answer = llm_query(f"Try to answer the following query: {query}. Here are the documents:\\n{chunk_str}. Only answer if you are confident in your answer based on the evidence.")
    answers.append(answer)
    print(f"I got the answer from chunk {i}: {answer}")
final_answer = llm_query(f"Aggregating all the answers per chunk, answer the original query about total number of jobs: {query}\\n\\nAnswers:\\n" + "\\n".join(answers))`);

const DEEP = example(`# Suppose we have a sub-task that itself requires multi-step reasoning with code
# For example, analyzing a huge sub-context that needs its own chunking and aggregation
sub_context = "\\n".join(context[500:1000])  # A large sub-section
answer = rlm_query(sub_context, "What are the key themes across these 500 documents?")
print(f"Deep analysis result: {answer}")`);

const SHELL = example(`run = bash("npm test 2>&1", timeout_s=600)
print(run.exit_code, len(run))
failures = [line for line in run.splitlines() if "FAIL" in line]
print(failures[:20])`);

const [INTRO, , TRANSCRIPT, ENDING] = PROMPT.trimEnd().split('\n\n') as [string, string, string, string];

/** The prompt of every agent of a session with the RLM loop, the root and its sub-agents alike. */
export function rlmPrompt(transcriptPath: string, imagePart = IMAGE_PART): string {
  const freehand = (text: string) => text.replaceAll('{transcript_path}', transcriptPath).replaceAll('{image_part}', imagePart);
  return `${INTRO}

Tool: repl. It runs Python code in a REPL environment that stays for the whole conversation and that can recursively query sub-LLMs, which you are strongly encouraged to use as much as possible.

A message to you is not sent to you whole: it is stored in the REPL, and you are told its type, its total characters, the char lengths of its chunks, and how it begins.

The REPL environment is initialized with:
1. A \`context\` variable that contains extremely important information about your query: the message, whole. You should check the content of the \`context\` variable to understand what you are working with. Make sure you look through it sufficiently as you answer your query.
2. A \`bash(command, timeout_s=120)\` function that runs a bash command (bash -lc) in the working directory and returns its combined stdout+stderr and the exit code as a string, with the code also as \`.exit_code\`; the process group is killed after timeout_s seconds. For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.
3. A \`llm_query(prompt)\` function that allows you to query an LLM (that can handle around 500K chars) inside your REPL environment, and \`llm_query_batched(prompts)\`, which queries one per prompt at the same time and returns the answers in order. The LLM is an agent like you: the prompt is the \`context\` variable of a REPL of its own, with the same functions, in the same working directory.
4. An \`rlm_query(context, query)\` function that does the same with a context that is any Python value (a list, a dict, a long string) and a query about it.
5. The ability to use \`print()\` statements to view the output of your REPL code and continue your reasoning.
At the last level of recursion a sub-LLM has no REPL and only answers its prompt.

You will only be able to see truncated outputs from the REPL environment, so you should use the query LLM function on variables you want to analyze. You will find this function especially useful when you have to analyze the semantics of the context. Use these variables as buffers to build up your final answer.
Make sure to explicitly look through the entire context in REPL before answering your query. An example strategy is to first look at the context and figure out a chunking strategy, then break up the context into smart chunks, and query an LLM per chunk with a particular question and save the answers to a buffer, then query an LLM with all the buffers to produce your final answer.

You can use the REPL environment to help you understand your context, especially if it is huge. Remember that your sub LLMs are powerful -- they can fit around 500K characters in their context window, so don't be afraid to put a lot of context into them. For example, a viable strategy is to feed 10 documents per sub-LLM query. Analyze your input data and see if it is sufficient to just fit it in a few sub-LLM calls!

When you want to execute Python code in the REPL environment, call the \`repl\` tool with the code. The examples below show the code of one call each. For example, a command's output is a variable, of which you print only what you need:
${SHELL}

Say we want our recursive model to search for the magic number in the context (assuming the context is a string), and the context is very long, so we want to chunk it:
${MAGIC}

As another example, when the context isn't that long (e.g. >100M characters), a simple but viable strategy is, based on the context chunk lengths, to combine them and recursively query an LLM over chunks. For example, if the context is a List[str], we ask the same query over each chunk:
${CHUNKS}

For a truly complex sub-task, you can use \`rlm_query\` to delegate it:
${DEEP}

${freehand(TRANSCRIPT)}

${freehand(ENDING)} You have two options:
1. Use FINAL(your final answer here) to provide the answer directly
2. Use FINAL_VAR(variable_name) to return a variable you have created in the REPL environment as your final output

Think step by step carefully, plan, and execute this plan immediately in your response -- do not just say "I will do this" or "I will do that". Output to the REPL environment and recursive LLMs as much as possible.
`;
}

/** The paper's sentence about the context, with the short prefix its algorithm gives the model first. */
export function contextMessage(meta: ContextMeta, query?: string): string {
  const more = meta.total > Array.from(meta.prefix).length;
  return [
    `Your context is a ${meta.type} with ${meta.total} total characters, and is broken up into chunks of char lengths: [${meta.lengths.join(', ')}].`,
    `It begins:\n${meta.prefix}${more ? '…' : ''}`,
    ...(query === undefined ? [] : [`Your query: ${query}`]),
    more
      ? 'You have not seen the rest of your context: it is the `context` variable of your REPL.'
      : 'That is all of it. It is also the `context` variable of your REPL.',
  ].join('\n\n');
}

export function textMeta(text: string): ContextMeta {
  const chars = Array.from(text);
  return { type: 'str', total: chars.length, lengths: [chars.length], prefix: chars.slice(0, 200).join('') };
}

/** Whether a reply ends the task as the prompt says: with FINAL(...) or FINAL_VAR(...). */
export const hasFinal = (reply: string) => /FINAL(_VAR)?\(/.test(reply);

/** What a reply names as the final answer. A reply with neither tag is itself the answer. */
export function parseFinal(reply: string): { kind: 'text'; text: string } | { kind: 'variable'; name: string } {
  const variable = /FINAL_VAR\(\s*([^)]*?)\s*\)/.exec(reply);
  if (variable) return { kind: 'variable', name: variable[1]!.replace(/^["'`]|["'`]$/g, '').trim() };
  const direct = /FINAL\(([\s\S]*)\)/.exec(reply);
  return { kind: 'text', text: direct ? direct[1]!.trim() : reply.trim() };
}
