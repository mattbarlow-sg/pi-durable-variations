/** Public ESM API. Importing the library must not run either CLI or load the terminal. */
export {
  NativeHost,
  modelRef,
  LOOPS,
  type Loop,
  type NativeHostConfig,
  type NativeOpenOptions,
  type NativeForkOptions,
  type ConversationSettings,
} from './native-host.js';
export { THINKING_LEVELS, type ThinkingLevel } from './config.js';
export { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
export { branchUsage, type BranchUsage } from './usage.js';
// The same pieces `NativeHost` is made of, for a host that has its own Pi Durable harness.
export { createNativeScheduler } from './freehand/native-scheduler.js';
export { createFreeHandShellTool } from './freehand/bash.js';
export { NativeAdmission } from './freehand/native-admission.js';
export { nativeFilePath, TRANSCRIPT_FILE, type TranscriptLinks } from './freehand/native-export-file.js';
export { renderPrompt, UPSTREAM } from './freehand/upstream.js';
export {
  contextBlock,
  frontMatter,
  skillDirs,
  skills,
  skillsBlock,
  skillsContext,
  useSkillMessage,
  type Skill,
  type SkillFolder,
} from './freehand/skills.js';
export { createRecursiveCodeMode, FAILURE_SHOWN, offloadFailure, runRecursiveQuery, type ScriptFunction } from './recursive-codemode.js';
