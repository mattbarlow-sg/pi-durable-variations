# Third-party notices

The [ISC license](LICENSE) covers original contributions to Pi FreeHand.
The following materials retain their own licenses.

## Microsoft FreeHand

[FreeHand 0.1.5](https://github.com/microsoft/FreeHand/tree/67a968330f376e5b3791e2778caf27cd908c5781)
provides the prompt, Bash tool descriptions, agent loop rules and skill handling
ported in `src/freehand/`. The RLM prompt retains parts of the FreeHand prompt.
The Science adapter uses FreeHand's Harbor environment note.

The request fixtures also include prompt and tool text from FreeHand 0.1.4.
Each snapshot's `sources.json` in `experiments/request-overhead/fixtures/`
records the release URLs and integrity hashes for both FreeHand and Pi.

Copyright (c) Microsoft Corporation.

## Pi

The same fixtures include prompt and tool-schema text from
[Pi](https://github.com/earendil-works/pi) 1.8.0.

Copyright (c) 2026 Earendil Inc.

## MIT License for FreeHand and Pi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Recursive Language Models

The REPL instructions and examples in `src/rlm/prompt.ts` adapt prompts 1a and
1c from Appendix C of [Recursive Language Models](https://arxiv.org/abs/2512.24601v3)
by Alex L. Zhang, Tim Kraska and Omar Khattab, licensed under
[Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/).
This adaptation uses a tool call to execute Python, describes context size in
each message and adds Bash access and an example.
