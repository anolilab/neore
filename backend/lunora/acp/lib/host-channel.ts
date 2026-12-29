import { allowSays } from "@neore/ai/utils/permission-options";
import { requestHidesText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";

import type { vPendingPermission } from "../validators";

/** Where a host permission answer came from, when not the chat's own card or the computer's window: a tap on an action of the phone's push alert. */
export type HostAnswerChannel = "push-action";

/** Whether the request asks to leave the agent's plan mode. An older computer sends the kind (`switch_mode`) without the plan. */
const proposesPlan = (request: Pick<Infer<typeof vPendingPermission>, "plan" | "toolKind">): boolean =>
    request.plan !== undefined || request.toolKind === "switch_mode";

type AlertRequest = Pick<Infer<typeof vPendingPermission>, "command" | "folder" | "options" | "plan" | "resumed" | "target" | "tool" | "toolKind">;

/** Whether allowing it would also let later steps through, in words of the agent's that the alert does not show. */
const reachesFurther = (request: AlertRequest): boolean =>
    allowSays(request.options, { command: request.command, kind: request.toolKind, plan: request.plan }) !== undefined;

/**
 * Whether a field of the request that this alert may still allow holds a hidden character that nothing explains. The alert shows none of
 * them, so the person could not see it.
 */
const hidesText = ({ folder, options, target, tool }: AlertRequest): boolean => requestHidesText({ folder, options, target, tool });

/**
 * Whether a request may be allowed from the phone's alert. The alert shows no tool, command or target, so a request that runs a command
 * is answered where the command is shown: the web card or the computer's window. That is one with a `command`, and one the agent
 * called an `execute` tool, whose command the computer did not find under the keys it reads (`commandOf`). A request from a computer that
 * sent no kind is judged by its `command` alone. A request that proposes a plan is answered where the plan can be read, too. A request
 * whose allow reaches further than the one step is answered where the agent's words for it are shown. A request
 * with only a target (a file path) may still be allowed from the alert: the alert's stated limit. A request whose tool, target, folder
 * or option names hold a hidden character is not: the alert cannot spell it out. Nor is one of a resumed chat: the alert's
 * text is the same for every request, so it cannot say that Neore does not know everything the session read.
 */
export const allowedFromPhoneAlert = (request: AlertRequest): boolean =>
    request.command === undefined &&
    request.toolKind !== "execute" &&
    request.resumed !== true &&
    !proposesPlan(request) &&
    !reachesFurther(request) &&
    !hidesText(request);

/**
 * Why an answer is refused for coming from `channel`, in words for the person; `undefined` when it may go on. Only an allow can be refused: a decline, by flag or by the request's reject option, always goes on.
 * Like `chat/lib/approved-in-the-chat.ts`, the channel is the client's own word: this keeps the honest phone app from allowing what it
 * cannot show, and is no boundary against the account's own owner.
 */
export const hostChannelRefusal = (channel: HostAnswerChannel | undefined, allowing: boolean, request: AlertRequest): string | undefined => {
    if (channel !== "push-action" || !allowing || allowedFromPhoneAlert(request)) {
        return undefined;
    }

    if (proposesPlan(request)) {
        return "This request proposes a plan that only the chat or your computer shows. Open it there to read the plan and allow it.";
    }

    if (reachesFurther(request)) {
        return "Allowing this request also lets later steps through, which only the chat or your computer shows. Open it there to read it and allow it.";
    }

    if (hidesText(request)) {
        return "This request holds hidden characters that only the chat or your computer shows. Open it there to read them and allow it.";
    }

    if (request.command === undefined && request.toolKind !== "execute") {
        return "This request comes from a resumed session, and Neore does not know everything it read before. Open the chat to read the request and allow it.";
    }

    return "This request runs a command that only the chat or your computer shows. Open it there to read the command and allow it.";
};
