/**
 * The setup-script card of one approved folder: the whole of `.neore/setup`, an Approve for exactly the text shown, whether the agent waits
 * for it, and how the last run went. Read when it is opened and after each of its own actions, never in the background, so no text is swapped
 * under the pointer. The script is repository content: `textContent` only.
 */
import type { SetupView } from "../../acp/setup/worktree-setup";
import type { AcpConsent } from "../../acp/types";
import { $, element } from "./dom";
import { APPROVE_GUARD_MS } from "./hooks-panel";
import { scrollBox } from "./scroll-box";

type Folder = Pick<AcpConsent, "folderId" | "folderPath">;

/** Runs an action of the card and shows what it failed with (`acp-page.ts#guarded`). */
type Guarded = (action: () => Promise<void>) => unknown;

const setupStateText = (view: Pick<SetupView, "approved" | "state">): string => {
    const text: Record<SetupView["state"], string> = {
        approved: "Approved. It runs in each new worktree of this folder before an agent works there.",
        changed: "This file is not the version you approved, so it does not run. Read it and approve it again.",
        invalid: "This file is never run: it has to be a plain text file inside the folder, at most 64 KiB, without hidden characters.",
        none: "This folder has no .neore/setup file.",
        unapproved: "Not approved, so it does not run.",
    };

    return view.state === "none" && view.approved ? `${text.none} The approval is kept for a worktree that has the approved version.` : text[view.state];
};

const button = (label: string, onClick: () => unknown): HTMLButtonElement => {
    const created = element("button", label);

    created.type = "button";
    created.addEventListener("click", onClick);

    return created;
};

const block = (label: string, content: string): HTMLPreElement => {
    const pre = element("pre", content);

    // A long script scrolls: the keyboard has to reach it.
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", label);

    return pre;
};

/** A script to approve, with the line that says when it goes on below its block: `approve` is the button that carries it. */
const scriptBlock = (label: string, script: string, approve: HTMLElement | undefined): HTMLElement[] => {
    const pre = element("pre", script);

    return [pre, scrollBox(pre, label, approve === undefined ? [] : [approve]).note];
};

/** Counts the cards opened or closed, and the draws: a read or a button of an older one does nothing. */
const shown = { card: 0, drawn: 0 };

const close = (): void => {
    shown.card += 1;
    shown.drawn += 1;
    $("acp-setup").replaceChildren();
    $("acp-setup").hidden = true;
};

export const openSetupPanel = (folder: Folder, guarded: Guarded): void => {
    shown.card += 1;

    const { card } = shown;
    const draw = async (): Promise<void> => {
        const view = await globalThis.neoreDevice.acpSetup(folder.folderId);

        // Another folder's card was opened, or this one closed, while it was read.
        if (shown.card !== card) {
            return;
        }

        shown.drawn += 1;

        const mine = shown.drawn;
        const then = (action: () => Promise<unknown>) => () =>
            guarded(async () => {
                if (shown.drawn !== mine) {
                    return;
                }

                await action();
                await draw();
            });
        const approve = (label: string, hash: string): HTMLButtonElement => {
            const created = button(label, then(async () => await globalThis.neoreDevice.acpSetupApprove(folder.folderId, hash)));

            // Held back for a moment after it is drawn, so a click aimed at something else cannot land on it.
            created.disabled = true;
            setTimeout(() => {
                created.disabled = false;
            }, APPROVE_GUARD_MS);

            return created;
        };
        const parts: HTMLElement[] = [
            element("h3", `Setup script of ${folder.folderPath}`),
            element(
                "p",
                "The repository's .neore/setup can say anything. Once you approve it, it runs with bash in each new worktree made for a thread, with your rights and outside the shell sandbox, without the variables you set for agents. The approval is for the text of this file alone: what it calls (package scripts, build files) comes from the checkout and can change without asking you. Not run on Windows.",
                "muted",
            ),
            element("p", `${setupStateText(view)}${view.running ? " It is running now." : ""}`, "muted"),
        ];
        const actions: HTMLElement[] = [];

        const approveScript = view.hash !== undefined && view.state !== "approved" ? approve("Approve this script", view.hash) : undefined;

        if (view.script !== undefined) {
            parts.push(...scriptBlock("The setup script in this folder", view.script, approveScript));
        }

        if (approveScript !== undefined) {
            actions.push(approveScript);
        }

        if (view.worktree !== undefined && !view.worktree.approved) {
            const approveWorktree = approve("Approve the worktree's version", view.worktree.hash);

            parts.push(
                element("p", "The last new worktree had another version, which was not run:", "muted"),
                ...scriptBlock("The setup script of the last new worktree", view.worktree.script, approveWorktree),
            );
            actions.push(approveWorktree);
        }

        if (view.approved) {
            const box = element("input");
            const label = element("label");

            box.type = "checkbox";
            box.checked = view.hold;
            box.addEventListener(
                "change",
                then(async () => {
                    try {
                        await globalThis.neoreDevice.acpSetupHold(folder.folderId, box.checked);
                    } catch (error) {
                        // Not saved: the box shows what is.
                        box.checked = view.hold;

                        throw error;
                    }
                }),
            );
            label.append(box, " Hold the agent until setup ends");
            actions.push(label, button("Revoke approval", then(async () => await globalThis.neoreDevice.acpSetupRevoke(folder.folderId))));
        }

        actions.push(button("Refresh", then(async () => {})), button("Close", close));

        const row = element("div", undefined, "row");

        row.append(...actions);
        parts.push(row);

        if (view.last !== undefined) {
            parts.push(element("p", view.last.result === "" ? "Output of the last run:" : `Last run: ${view.last.result}`, "muted"));

            if (view.last.output !== "") {
                parts.push(block("The end of the last run's output", view.last.output));
            }
        }

        $("acp-setup").replaceChildren(...parts);
        $("acp-setup").hidden = false;
    };

    guarded(draw);
};
