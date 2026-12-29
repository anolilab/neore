/**
 * Why a run may not store text that later runs will follow (`scheduleFollowUp`, `createAgent`, `updateProject`), from what the run knows.
 */
import type { ToolCtx as ToolContext } from "../../agent/client";
import { servesUser } from "../../lib/shard-context";

/**
 * Pieces of the system prompt that someone other than the person may have written, by the kinds the run records
 * (`lib/system-context-kinds.ts`): knowledge-base excerpts (a collection another member shared fills them), the notes the assistant
 * wrote from earlier chats (`learned-procedures-by-others` when one was edited from a sign-in not the person's own), a memory written from a
 * sign-in not the person's own (`memories-by-others`: an admin acting as them, an extension's grant, or an import from one), a project another member owns (`project-shared`: an organization project's context and rule files can be
 * edited only by its owner, who may not be the person), a project's team notes (`team-notes`: other members write them), the thread's stored instructions and response language (a former editor of the
 * chat may have set them), and anything the run never recorded. Text an admin wrote while acting as the owner has kinds ending in
 * `-impersonated`. The person's own memories, own project, personalization and bot do not refuse.
 */
const UNTRUSTED_PROMPT_KINDS: ReadonlySet<string> = new Set([
    "knowledge",
    "learned-procedures",
    "learned-procedures-by-others",
    "memories-by-others",
    "project-shared",
    "team-notes",
    "thread-instructions",
    "thread-language",
    "unrecorded",
]);

/**
 * Skill text: the enabled skills' descriptions (`skills`) and an invoked skill's instructions (`skill-instructions`). A skill's author
 * can be anyone the person enabled it from, a marketplace or an organization, and where the run records its kinds nothing tells the
 * person's own skill from another's: the run is handed a skill's name, description and slug only, and a skill's stored `source` is
 * supplied by the client. So, as `injectsSkillText` does, any skill text refuses; a kind for third-party skills alone would need the
 * author recorded with the run first.
 */
const SKILL_PROMPT_KINDS: ReadonlySet<string> = new Set(["skill-instructions", "skills", "skills-by-others"]);

/** Why the system prompt holds text the person may not have written, in words for the person; `undefined` when it holds none. */
export const promptRefusal = (systemContext: ReadonlyArray<string>): string | undefined => {
    if (systemContext.some((kind) => UNTRUSTED_PROMPT_KINDS.has(kind) || kind.endsWith("-impersonated"))) {
        return "This chat's instructions or knowledge-base excerpts could have written the request. Ask the person to set it up in a chat without them.";
    }

    if (systemContext.some((kind) => SKILL_PROMPT_KINDS.has(kind))) {
        return "A skill is enabled or invoked in this chat, and a skill's text can be written by someone else (a marketplace or an organization), which cannot be told apart yet. Ask the person to set it up in a chat with no skills enabled.";
    }

    return undefined;
};

/** Why this turn may not set up or change what is the owner's; `undefined` when it is the owner's own, in their own chat. */
export const turnRefusal = (context: ToolContext): string | undefined => {
    if (context.headless === true || !context.userId || !context.threadId) {
        return "This can be set up only in a chat the person is in.";
    }

    // Impersonating, or a turn the owner did not start (or one that recorded none): never set up something that reaches later runs.
    if (context.runTurn === undefined || context.runTurn.impersonated || context.startedBy !== context.userId) {
        return "This can be set up only by the chat owner, in their own session.";
    }

    return servesUser(context.userId) ? undefined : "This can be set up only in the owner's own chat.";
};

/** Why a call is refused before anything is created, from what the run knows and the model has read; `undefined` when it may go on. */
export const runRefusal = (context: ToolContext): string | undefined =>
    // The system prompt is read too: the excerpts and instructions in it reach the model without being a message.
    turnRefusal(context) ?? promptRefusal(context.runTurn?.systemContext ?? []);
