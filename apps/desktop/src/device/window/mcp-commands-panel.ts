/**
 * The review of command servers found in other coding agents' user-level files (`../mcp-commands.ts`). The person looks,
 * ticks, and is asked once more per server in a native dialog: nothing is added from here without all three. Everything shown
 * came from a file on this computer, so it is rendered with `textContent` only. No variable value is in the view.
 */
import type { CommandRowView, CommandsFileView, CommandsResult, CommandsView } from "../mcp-commands";
import { $, element, ipcMessage } from "./dom";
import { ReviewTicks } from "./mcp-import-ticks";

const ticks = new ReviewTicks();
/** The review on screen, so a redraw of it does not move the keyboard again. */
const panel: { shown?: string } = {};

const updateAdd = (): void => {
    const count = ticks.count();

    ($("mcp-commands-add") as HTMLButtonElement).disabled = count === 0;
    $("mcp-commands-count").textContent = count === 0 ? "Nothing is ticked." : `${count} ticked.`;
};

const rowItem = (row: CommandRowView): HTMLLIElement => {
    const item = element("li");

    if (row.line === null) {
        item.append(element("span", `${row.name} — cannot be added`, "muted"));
    } else {
        const label = element("label", undefined, "check");
        const box = element("input");

        box.type = "checkbox";
        box.checked = ticks.isTicked(row.id);
        box.addEventListener("change", () => {
            ticks.set(row.id, box.checked);
            updateAdd();
        });
        label.append(box, element("span", row.name));
        item.append(label, element("code", row.line));
        item.append(element("span", `Network: ${row.network}.${row.envNames.length > 0 ? ` Variables, values kept on this computer: ${row.envNames.join(", ")}.` : ""}`, "muted"));
    }

    if (row.notes.length > 0) {
        item.append(element("span", `Note: ${row.notes.join("; ")}.`, "muted"));
    }

    return item;
};

const fileSection = (file: CommandsFileView): HTMLElement => {
    const section = element("section");

    section.append(element("h4", file.source));

    if (file.note !== "") {
        section.append(element("p", file.note, "muted"));
    }

    if (file.rows.length > 0) {
        const list = element("ul");

        list.append(...file.rows.map((row) => rowItem(row)));
        section.append(list);
    }

    return section;
};

const render = (view: CommandsView | null): void => {
    $("mcp-commands-review").hidden = view === null;

    if (view === null) {
        panel.shown = undefined;
        $("mcp-commands-files").replaceChildren();

        return;
    }

    $("mcp-commands-files").replaceChildren(...view.files.map((file) => fileSection(file)));
    updateAdd();

    // A review that just appeared takes the keyboard to its heading; a redraw of the same one does not move it.
    if (panel.shown !== view.reviewId) {
        panel.shown = view.reviewId;
        $("mcp-commands-review-heading").focus();
    }
};

const show = (view: CommandsView | null): void => {
    ticks.receive(view);
    render(view);
};

const fail = (error: unknown): void => {
    $("mcp-commands-error").textContent = ipcMessage(error);
};

const summary = (result: CommandsResult): string => {
    const parts: string[] = [];

    if (result.added.length === 0) {
        parts.push("Nothing was added.");
    } else {
        parts.push(`Added ${result.added.length} ${result.added.length === 1 ? "server" : "servers"}: ${result.added.join(", ")}.`);
    }

    if (result.declined > 0) {
        parts.push(`${result.declined} not confirmed.`);
    }

    for (const other of result.skipped) {
        parts.push(`${other.name} was left out: ${other.reasons.join("; ")}.`);
    }

    return parts.join(" ");
};

export const initMcpCommands = async (): Promise<void> => {
    $("mcp-commands-start").addEventListener("click", async () => {
        $("mcp-commands-error").textContent = "";
        $("mcp-commands-result").textContent = "";

        try {
            const view = await globalThis.neoreDevice.mcpCommandsStart();

            show(view);

            if (view === null) {
                $("mcp-commands-result").textContent = "Nothing was read.";
            }
        } catch (error) {
            fail(error);
        }
    });

    $("mcp-commands-add").addEventListener("click", async () => {
        const chosen = ticks.send();

        if (chosen === undefined) {
            return;
        }

        $("mcp-commands-error").textContent = "";

        try {
            const result = await globalThis.neoreDevice.mcpCommandsAdd(chosen.reviewId, chosen.ids);

            $("mcp-commands-result").textContent = summary(result);
        } catch (error) {
            fail(error);
        }

        // The review ends with a write or an error, and stays open when nothing was confirmed.
        show(await globalThis.neoreDevice.mcpCommandsCurrent());
    });

    $("mcp-commands-close").addEventListener("click", async () => {
        const reviewId = panel.shown;

        if (reviewId !== undefined) {
            try {
                await globalThis.neoreDevice.mcpCommandsCancel(reviewId);
            } catch (error) {
                fail(error);
            }
        }

        show(await globalThis.neoreDevice.mcpCommandsCurrent());
    });

    show(await globalThis.neoreDevice.mcpCommandsCurrent());
};
