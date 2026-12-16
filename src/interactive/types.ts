export type Row = {
  kind: 'user' | 'assistant' | 'tool' | 'edit' | 'info' | 'error';
  text: string;
  output?: string;
  running?: boolean;
  failed?: boolean;
  /** A cell of the RLM loop's REPL: Python code, not a shell command. */
  python?: boolean;
  /** Sub-calls the cell made: how many, how many have ended while it runs, and whether they are plain model calls. */
  subcalls?: { count: number; done?: number; plain: boolean };
};
export type View = {
  rows: Row[];
  footer: string;
  busy: boolean;
  queued: number;
  theme: 'auto' | 'light' | 'dark';
};
export type Actions = {
  send: (text: string) => void;
  interrupt: () => void;
  quit: () => void;
  recall: () => string | undefined;
  complete: (word: string) => string[];
};
export type Screen = {
  draw: (v: View) => void;
  pick: (title: string, items: string[]) => Promise<string | undefined>;
  stop: () => void;
};
