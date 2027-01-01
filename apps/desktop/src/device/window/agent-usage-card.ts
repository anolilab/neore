/** How it goes with showing what coding agents used on this computer. Only what was sent is asked for here, never a log. */
import type { AgentUsageView } from "../../agent-usage/sender";
import type { AgentUsageTrouble } from "../../agent-usage/trouble";
import { SOURCE_TEXT } from "./agent-usage-sources";
import { $, element, ipcMessage } from "./dom";

const TROUBLE: Record<AgentUsageTrouble, string> = {
    prices: "Neore has no price list yet, so nothing was read. It tries again by itself.",
    read: "The logs could not be read in time. Neore tries again by itself.",
    refused: "Your account does not take this from this computer now. Neore tries again when you start it the next time.",
    send: "The numbers could not be sent. Neore tries again by itself.",
    unread: "Its database could not be read, so nothing new was sent. It may be of a version Neore does not know yet. Neore tries again by itself.",
};

const counted = (count: number, one: string, many: string): string => `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** What is said below the ticks: a paragraph for the whole, then one for each source that is ticked. */
export const agentUsageStatus = (view: AgentUsageView, timeOf: (at: number) => string): string[] => {
    const said: string[] = [];

    if (view.isDeleting) {
        said.push("What this computer sent is being deleted from your account. Neore keeps asking until that is confirmed, also after a restart.");
    }

    if (!view.isOn) {
        return said;
    }

    if (view.sources.length === 0) {
        said.push("No agent is ticked, so nothing is read.");
    } else if (view.isRunning) {
        said.push("Counting and sending…");
    }

    for (const { sentAt, source, trouble, unreadFiles, unreadLines } of view.sources) {
        const parts = [`${SOURCE_TEXT[source].name}: ${sentAt === undefined ? "nothing was sent yet" : `last sent ${timeOf(sentAt)}`}.`];

        if (trouble !== undefined && !view.isRunning) {
            parts.push(TROUBLE[trouble]);
        }

        if (unreadFiles + unreadLines > 0) {
            parts.push(
                `${counted(unreadFiles, "file", "files")} and ${counted(unreadLines, "line", "lines")} of the logs could not be read, so the numbers may be too low.`,
            );
        }

        said.push(parts.join(" "));
    }

    return said;
};

/** The state below the ticks, and the button that sends now. The switch itself is one of `AGENT_SWITCHES` (`device.ts`). Returns what draws them again. */
export const initAgentUsage = (): (() => Promise<void>) => {
    const now = $<HTMLButtonElement>("agent-usage-now");
    const status = $("agent-usage-status");
    const error = $("agent-usage-now-error");

    const render = async (): Promise<void> => {
        const view = await globalThis.neoreDevice.agentUsageGet();
        const said = agentUsageStatus(view, (at) => new Date(at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }));

        now.hidden = view.sources.length === 0;
        now.disabled = view.isRunning;
        status.hidden = said.length === 0;

        // Written only when it changed, so nothing is announced twice.
        if (status.textContent !== said.join("")) {
            status.replaceChildren(...said.map((text) => element("p", text)));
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
