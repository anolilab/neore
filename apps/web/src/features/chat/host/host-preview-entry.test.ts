// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { enterPreview, isPreviewEntry, openPreviewTab } from "./host-preview-entry";

vi.mock("@/lib/env", () => {
    return { default: {} };
});

const SHARE = "abcdefghijklmnopqrstuvwxyz";
const ENTRY = `https://${SHARE}.previews.example/__neore/enter`;

afterEach(() => {
    vi.restoreAllMocks();
});

describe("entering a shared preview", () => {
    it("posts a ticket to an entry on this build's domain only", () => {
        expect(isPreviewEntry(ENTRY, "previews.example")).toBe(true);
        expect(isPreviewEntry(ENTRY, undefined)).toBe(false);

        for (const other of [
            `https://${SHARE}.evil.example/__neore/enter`,
            `https://${SHARE}.previews.example.evil.example/__neore/enter`,
            `https://${SHARE}.previews.example:8443/__neore/enter`,
            `https://user@${SHARE}.previews.example/__neore/enter`,
            `https://${SHARE}.previews.example/__neore/enter?next=1`,
            "https://tunnel.previews.example/__neore/enter",
            "data:text/html,x",
            "",
        ]) {
            expect(isPreviewEntry(other, "previews.example"), other).toBe(false);
        }
    });

    it("sends the ticket in a form's body to the frame it names, and leaves nothing of it on the page", () => {
        const sent: Record<string, string>[] = [];
        const policies: string[] = [];

        vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
            policies.push((node as unknown as HTMLMetaElement).content);

            return node;
        });

        vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {
            const form = document.forms[0] as HTMLFormElement;

            sent.push({ action: form.action, method: form.method, target: form.target, ticket: String(new FormData(form).get("ticket")) });
        });
        enterPreview({ action: ENTRY, ticket: "secret" }, "frame-1");

        expect(sent).toEqual([{ action: ENTRY, method: "post", target: "frame-1", ticket: "secret" }]);
        expect(document.body.childElementCount).toBe(0);
        // Without it a browser may send `Origin: null`, and the relay lets nobody in.
        expect(policies).toEqual(["strict-origin"]);
    });

    it("cuts a new tab off from this page before anything is loaded into it, and says when there is none", () => {
        const tab = { opener: globalThis } as unknown as Window;
        const open = vi.spyOn(globalThis, "open").mockReturnValueOnce(tab).mockReturnValueOnce(null);

        expect(openPreviewTab("tab-1")).toBe(tab);
        expect(tab.opener).toBeNull();
        expect(open).toHaveBeenCalledWith("", "tab-1");
        expect(openPreviewTab("tab-2")).toBeUndefined();
    });
});
