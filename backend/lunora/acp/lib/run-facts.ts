/**
 * What a run nobody is there for is held to, as every place that tells the person of it says it: the backend, the web and, by a test (`run-limits.test.ts`), the computer's
 * window, its core and the docs. Imports nothing, so the web can read it.
 */

/** The switch in the computer's own window, which has no other language. */
export const SWITCH_NAME = "May be started without me";

/** Where that window has the agents with their approved folders, and where it has what a folder allows: the page and the box, as it calls them. */
export const AGENTS_PLACE = "Coding agents → Agents";
export const FOLDERS_PLACE = "Coding agents → Folder features";

/** The switch under it, for runs that bring text others wrote. */
export const OTHERS_SWITCH_NAME = "Also by webhooks, with text others wrote";

/** The most of the day's runs that may bring such text (`MAX_OTHERS_A_DAY` in `unattended/runs.rs`), and the most at once (`MAX_OTHERS_TURNS` in `origin-prompts.ts`). */
export const MAX_OTHERS_RUNS_A_DAY = 8;
export const MAX_OTHERS_TURNS = 1;

/** Of the worktrees a folder takes, those that such a run leaves free: a run's worktree stays while anything is in it, so senders could fill the folder for the person's own runs. */
export const PLACES_KEPT_FROM_OTHERS = 2;

/** Whether what starts a run brings text somebody else can have written (`RunSource::brings_others_text` in `envelope.rs`). No rule of the person's answers in such a run. */
export const bringsOthersText = (source: string | undefined): boolean => source === "webhook";

/** How long a run waits for a computer that is off, or has as many at work as it takes. */
export const RUN_WAIT_MINUTES = 15;

/** As many runs as leave on one computer in 24 hours. The computer counts them itself (`MAX_A_DAY` in `unattended/runs.rs`) and has the last word. */
export const MAX_RUNS_A_DAY = 24;

/** From room for this many more runs in a folder on, the person is told how to make more. */
export const FEW_PLACES = 2;
