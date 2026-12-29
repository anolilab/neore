/** Enter in the password field answers a prompt that asks for a password, and nothing else. */
import { describe, expect, it, vi } from "vitest";

import type { Prompt } from "../types";
import { confirmOnEnter } from "./secret-field";

const press = (kind: Prompt["body"]["kind"] | null, { isHeld = false, key = "Enter" } = {}) => {
    const field = new EventTarget();
    const confirm = vi.fn();

    confirmOnEnter(field as unknown as HTMLElement, {
        confirm,
        current: () => (kind === null ? null : ({ body: { kind }, id: 1 } as Prompt)),
        isHeld: () => isHeld,
    });
    field.dispatchEvent(Object.assign(new Event("keydown"), { key }));

    return confirm;
};

describe("Enter in the field for a secret", () => {
    it.each(["passphrase", "sudo"] as const)("answers a %s prompt", (kind) => {
        expect(press(kind)).toHaveBeenCalledOnce();
    });

    it.each(["call", "hostConnect", "hostKey", "hostKeyChanged", "hostPairing", "pairing", null] as const)("answers nothing on %s", (kind) => {
        expect(press(kind)).not.toHaveBeenCalled();
    });

    it("answers nothing for another key, or while the buttons are held back", () => {
        expect(press("sudo", { key: "a" })).not.toHaveBeenCalled();
        expect(press("sudo", { isHeld: true })).not.toHaveBeenCalled();
    });
});
