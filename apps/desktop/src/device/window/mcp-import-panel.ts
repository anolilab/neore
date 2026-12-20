/**
 * The review of MCP servers found in other coding agents' config files (`../mcp-import.ts`). It is the only place the servers
 * are ticked: the Neore app gets nothing the person did not tick here. Everything shown came from a file on this computer, so
 * it is rendered with `textContent` only. No header, token or variable is in the view, so none can be drawn.
 */
import type { ReviewFile, ReviewRow, ReviewView } from "../mcp-import";
import { ReviewTicks } from "./mcp-import-ticks";

const $ = <Element extends HTMLElement = HTMLElement>(id: string): Element => {
    const element = document.querySelector<Element>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

/** Electron prefixes a rejected invoke with this; the reason follows. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/u;

const ticks = new ReviewTicks();
/** The review on screen, so a redraw of it does not move the keyboard again. */
const panel: { shown?: string } = {};

const element = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text?: string, className?: string): HTMLElementTagNameMap[Tag] => {
    const created = document.createElement(tag);

    if (text !== undefined) {
        created.textContent = text;
    }

    if (className !== undefined) {
        created.className = className;
    }

    return created;
};

const rowItem = (row: ReviewRow): HTMLLIElement => {
    const item = element("li");
    const label = element("label", undefined, "check");
    const box = element("input");
    const text = element("span", `${row.name} — ${row.url} (${row.protocol === "sse" ? "server-sent events" : "streamable HTTP"})`);

    box.type = "checkbox";
    box.checked = ticks.isTicked(row.id);
    box.addEventListener("change", () => {
        ticks.set(row.id, box.checked);
        updateSend();
    });
    label.append(box, text);
    item.append(label);

    if (row.issues.length > 0) {
        item.append(element("span", `Note: ${row.issues.join("; ")}.`, "muted"));
    }

    return item;
};

const fileSection = (file: ReviewFile): HTMLElement => {
    const section = element("section");

    section.append(element("h2", file.source));

    if (file.note !== "") {
        section.append(element("p", file.note, "muted"));
    }

    if (file.rows.length > 0) {
        const list = element("ul");

        list.append(...file.rows.map((row) => rowItem(row)));
        section.append(list);
    }

    if (file.skipped.length > 0) {
        const skipped = element("ul", undefined, "muted");

        skipped.append(...file.skipped.map((entry) => element("li", `${entry.name} — cannot be imported: ${entry.issues.join("; ") || "its kind is not known"}.`)));
        section.append(skipped);
    }

    return section;
};

const updateSend = (): void => {
    const count = ticks.count();

    ($("mcp-import-review-send") as HTMLButtonElement).disabled = count === 0;
    $("mcp-import-review-count").textContent = count === 0 ? "Nothing is ticked." : `${count} ticked.`;
};

const render = (view: ReviewView | null): void => {
    const root = $("mcp-import-review");

    root.hidden = view === null;

    if (view === null) {
        panel.shown = undefined;
        $("mcp-import-review-files").replaceChildren();

        return;
    }

    $("mcp-import-review-scope").hidden = view.scope !== "project";
    $("mcp-import-review-files").replaceChildren(...view.files.map((file) => fileSection(file)));
    $("mcp-import-review-commands").hidden = view.commands === 0;
    $("mcp-import-review-commands").textContent = `${view.commands} command server${view.commands === 1 ? "" : "s"}: ${view.commands === 1 ? "it runs" : "they run"} a program on this computer, so ${view.commands === 1 ? "it is" : "they are"} not offered here.`;
    $("mcp-import-review-error").textContent = "";
    updateSend();

    // A review that just appeared takes the keyboard to its heading; a redraw of the same one does not move it.
    if (panel.shown !== view.reviewId) {
        panel.shown = view.reviewId;
        $("mcp-import-review-heading").focus();
    }
};

const refresh = async (): Promise<void> => {
    const view = await globalThis.neoreDevice.mcpImportCurrent();

    ticks.receive(view);
    render(view);
};

const fail = (error: unknown): void => {
    const text = String(error instanceof Error ? error.message : error).replace(IPC_PREFIX, "");

    $("mcp-import-review-error").textContent = text;
    $("settings-status").textContent = text;
};

export const initMcpImport = async (): Promise<void> => {
    $("mcp-import-review-heading").tabIndex = -1;

    $("mcp-import-review-send").addEventListener("click", async () => {
        const chosen = ticks.send();

        if (chosen === undefined) {
            return;
        }

        let failure: unknown;

        try {
            await globalThis.neoreDevice.mcpImportSend(chosen.reviewId, chosen.ids);
        } catch (error) {
            failure = error;
        }

        // The review may be over by now: the reason goes where it stays visible.
        await refresh();

        if (failure !== undefined) {
            fail(failure);
        }
    });

    $("mcp-import-review-close").addEventListener("click", async () => {
        const reviewId = panel.shown;

        if (reviewId !== undefined) {
            try {
                await globalThis.neoreDevice.mcpImportCancel(reviewId);
            } catch (error) {
                fail(error);
            }
        }

        await refresh();
    });

    globalThis.neoreDevice.onMcpImport(() => refresh());
    await refresh();
};
