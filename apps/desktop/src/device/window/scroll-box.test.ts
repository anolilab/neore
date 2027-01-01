/** A block that does not show all of its text says so under it, and the Allow buttons carry that line. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scrollBox } from "./scroll-box";

class FakeElement {
    public clientHeight = 200;

    public clientWidth = 400;

    public hidden = false;

    public id = "";

    public scrollHeight = 200;

    public scrollWidth = 400;

    public textContent = "";

    private readonly attributes = new Map<string, string>();

    public getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }

    public removeAttribute(name: string): void {
        this.attributes.delete(name);
    }

    public setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }
}

const observer = { resized: () => {} };

const setUp = (text: string, size: Partial<FakeElement> = {}) => {
    const box = Object.assign(new FakeElement(), { textContent: text, ...size });
    const allow = new FakeElement();

    allow.setAttribute("aria-describedby", "warning");

    const { note } = scrollBox(box as unknown as HTMLElement, "Command", [allow as unknown as HTMLElement]);

    return { allow, box, note };
};

beforeEach(() => {
    vi.stubGlobal("document", { createElement: () => new FakeElement() });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal(
        "ResizeObserver",
        // eslint-disable-next-line prefer-arrow-callback -- a constructor mock must be a `function`
        vi.fn(function ResizeObserverStub(callback: () => void) {
            observer.resized = callback;

            return { observe: vi.fn() };
        }),
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("the line under a block that scrolls", () => {
    it("says how many lines a command has when some are out of view, and describes the Allow button with it", () => {
        const { allow, note } = setUp(`ls${"\n".repeat(60)}rm -rf x`, { scrollHeight: 1200 });

        expect(note.hidden).toBe(false);
        expect(note.textContent).toBe("61 lines. Scroll to read all of it.");
        expect(allow.getAttribute("aria-describedby")).toBe(`warning ${note.id}`);
    });

    it("says it of one long line, which wraps out of view or runs out to the side", () => {
        for (const size of [{ scrollHeight: 900 }, { scrollWidth: 900 }]) {
            const { note } = setUp("a".repeat(9000), size);

            expect(note.hidden).toBe(false);
            expect(note.textContent).toBe("Too long to show at once. Scroll to read all of it.");
        }
    });

    it("shows until the block was drawn, and goes once everything fits", () => {
        const { allow, box, note } = setUp("ls", { clientHeight: 0, scrollHeight: 0 });

        expect(note.hidden).toBe(false);

        Object.assign(box, { clientHeight: 200, scrollHeight: 201 });
        observer.resized();

        expect(note.hidden).toBe(true);
        expect(allow.getAttribute("aria-describedby")).toBe("warning");
    });

    it("says nothing of a block with no text in it", () => {
        expect(setUp("", { clientHeight: 0 }).note.hidden).toBe(true);
    });
});
