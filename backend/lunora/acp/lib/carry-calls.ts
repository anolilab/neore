import { handoffOutputToKeep, reasonOfHandoffWord } from "./handoff-result";
import { moveOutputToKeep, reasonOfMoveWord } from "./move-result";
import { retireOutputToKeep, retireReasonOf } from "./retire-result";

/**
 * How the row of a call that answers with a closed document, or a list of the person's paths, is written when it ends: which output it may keep, and the closed code its reason
 * is kept as (the audit list and the export show it as it is stored). The relay's own words and a path never reach the row.
 */
interface CarryCall {
    outputToKeep: typeof moveOutputToKeep;
    reasonOf: (word: string | undefined) => string;
}

const CARRY_CALLS: ReadonlyMap<string, CarryCall> = new Map<string, CarryCall>([
    ["acp_handoff", { outputToKeep: handoffOutputToKeep, reasonOf: reasonOfHandoffWord }],
    ["acp_move", { outputToKeep: moveOutputToKeep, reasonOf: reasonOfMoveWord }],
    ["acp_retire", { outputToKeep: retireOutputToKeep, reasonOf: retireReasonOf }],
]);

export const carryCallOf = (toolName: string): CarryCall | undefined => CARRY_CALLS.get(toolName);
