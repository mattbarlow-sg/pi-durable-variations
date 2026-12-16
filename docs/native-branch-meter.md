# The status line and usage

After every turn, the final one included, the model gets upstream FreeHand's status line as a harness note:

```
[harness] turn 7 | context 12,345 / 272,000 tokens | total in 456,789 (cached 1,000) out 2,345 | $0.13 | 1.5 min elapsed
```

`context` is the real input of the last request, taken from the answer's usage. The totals come from Pi's usage ledger of the conversation. The window is left out when the model's is unknown, and the cost when the model has no price. Each line is a `pi-freehand.native-meter` entry with the same numbers in its `data`; `host.usage(id)` and `branchUsage(entries, id)` read the newest one.

A fork has its own count, totals and clock. It can see its parent's lines in the history it inherits; its own first line is turn 1.
