/** How it goes with showing what Claude Code and Codex used on this computer. Only what was sent is asked for here, never a log. */
import type { AgentUsageView } from "../../agent-usage/sender";
import type { AgentUsageTrouble } from "../../agent-usage/trouble";
import { $, ipcMessage } from "./dom";

const TROUBLE: Record<AgentUsageTrouble, string> = {
    prices: "Neore has no price list yet, so nothing was read. It tries again by itself.",
    read: "The logs could not be read in time. Neore tries again by itself.",
    refused: "Your account does not take this from this computer now. Neore tries again when you start it the next time.",
    send: "The numbers could not be sent. Neore tries again by itself.",
};

const counted = (count: number, one: string, many: string): string => `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** What is said beside the switch, one paragraph. */
export const agentUsageStatus = (view: AgentUsageView, timeOf: (at: number) => string): string => {
    const said: string[] = [];

    if (view.isDeleting) {
        said.push("What this computer sent is being deleted from your account. Neore keeps asking until that is confirmed, also after a restart.");
    }

    if (!view.isOn) {
        return said.join(" ");
    }

    if (view.isRunning) {
        said.push("Counting and sending…");
    } else if (view.sentAt === undefined) {
        said.push("Nothing was sent yet.");
    }

    if (view.sentAt !== undefined) {
        said.push(`Last sent: ${timeOf(view.sentAt)}.`);
    }

    if (view.trouble !== undefined && !view.isRunning) {
        said.push(TROUBLE[view.trouble]);
    }

    if (view.unreadFiles + view.unreadLines > 0) {
        said.push(
            `${counted(view.unreadFiles, "file", "files")} and ${counted(view.unreadLines, "line", "lines")} of the logs could not be read, so the numbers may be too low.`,
        );
    }

    return said.join(" ");
};

/** The state below the switch, and the button that sends now. The switch itself is one of `AGENT_SWITCHES` (`device.ts`). Returns what draws them again. */
export const initAgentUsage = (): (() => Promise<void>) => {
    const now = $<HTMLButtonElement>("agent-usage-now");
    const status = $("agent-usage-status");
    const error = $("agent-usage-now-error");

    const render = async (): Promise<void> => {
        const view = await globalThis.neoreDevice.agentUsageGet();
        const text = agentUsageStatus(view, (at) => new Date(at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }));

        now.hidden = !view.isOn;
        now.disabled = view.isRunning;
        status.hidden = text === "";

        // Written only when it changed, so nothing is announced twice.
        if (status.textContent !== text) {
            status.textContent = text;
        }
    };

    now.addEventListener("click", async () => {
        now.disabled = true;
        error.textContent = "";

        try {
            await globalThis.neoreDevice.agentUsageSend();
        } catch (error_) {
            error.textContent = ipcMessage(error_);
        }

        await render();
    });
    globalThis.neoreDevice.onAgentUsage(async () => await render());

    return render;
};
