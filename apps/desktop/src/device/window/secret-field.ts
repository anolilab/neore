import type { Prompt } from "../types";

/** Whether the answer is typed text. */
export const isSecretPrompt = (kind: Prompt["body"]["kind"]): boolean => kind === "passphrase" || kind === "sudo";

/**
 * Enter in the field for a passphrase or password gives the answer, and only for a prompt that asks for one: for any other the same answer would
 * allow the request, whatever put the focus there.
 */
export const confirmOnEnter = (
    field: Pick<HTMLElement, "addEventListener">,
    { confirm, current, isHeld }: { confirm: () => unknown; current: () => Prompt | null; isHeld: () => boolean },
): void => {
    field.addEventListener("keydown", (event) => {
        const prompt = current();

        if (prompt === null || (event as KeyboardEvent).key !== "Enter" || isHeld() || !isSecretPrompt(prompt.body.kind)) {
            return;
        }

        event.preventDefault();
        confirm();
    });
};
