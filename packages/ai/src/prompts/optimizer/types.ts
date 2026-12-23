/**
 * Prompt-optimizer types.
 *
 * Ported (with attribution) from linshenkx/prompt-optimizer (MIT).
 * https://github.com/linshenkx/prompt-optimizer
 */

import type { SYSTEM_OPTIMIZER_STYLES, USER_OPTIMIZER_STYLES } from "./templates";

export type OptimizerKind = "user" | "system" | "iterate";

/** User-prompt optimization styles: `USER_OPTIMIZER_STYLES` (templates.ts) is the one list. */
export type UserOptimizerStyle = (typeof USER_OPTIMIZER_STYLES)[number];

/** System-prompt optimization styles: `SYSTEM_OPTIMIZER_STYLES` (templates.ts) is the one list. */
export type SystemOptimizerStyle = (typeof SYSTEM_OPTIMIZER_STYLES)[number];

/** Any optimizer style. Used when the caller doesn't care to discriminate. */
export type OptimizerStyle = UserOptimizerStyle | SystemOptimizerStyle | "iterate";

export interface OptimizerMessage {
    /** Mustache-style content. Supports `{{var}}` and `{{#helpers.toJson}}{{{var}}}{{/helpers.toJson}}`. */
    content: string;
    role: "system" | "user";
}

export interface OptimizerTemplate {
    description: string;
    id: OptimizerStyle;
    kind: OptimizerKind;
    messages: [OptimizerMessage, OptimizerMessage];
    name: string;
}
