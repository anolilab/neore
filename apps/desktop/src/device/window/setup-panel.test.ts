/**
 * The setup-script card as it behaves: an Approve that is held back after it is drawn, a card that was left behind drawing and doing nothing,
 * a box that shows what is saved. The page here is only as much of one as the card touches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SetupView } from "../../acp/setup/worktree-setup";
import { APPROVE_GUARD_MS } from "./hooks-panel";
import { openSetupPanel } from "./setup-panel";

class Node {
    public children: (Node | string)[] = [];

    public textContent = "";

    public checked = false;

    public disabled = false;

    public hidden = false;

    public className = "";

    public tabIndex = 0;

    public type = "";

    private readonly listeners = new Map<string, () => void>();

    private readonly attributes = new Map<string, string>();

    public constructor(public readonly tag: string) {}

    public append(...added: (Node | string)[]): void {
        this.children.push(...added);
    }

    public replaceChildren(...next: (Node | string)[]): void {
        this.children = next;
    }

    public addEventListener(name: string, listener: () => void): void {
        this.listeners.set(name, listener);
    }

    public setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }

    /** As a browser: a disabled control hears nothing. */
    public fire(name: string): void {
        if (!this.disabled) {
            this.listeners.get(name)?.();
        }
    }

    public all(): Node[] {
        return [this, ...this.children.flatMap((child) => (typeof child === "string" ? [] : child.all()))];
    }
}

let card: Node;

const textOf = (): string => card.all().map((node) => node.textContent).join(" ");
const named = (text: string): Node => card.all().find((node) => node.textContent === text) as Node;
const box = (): Node => card.all().find((node) => node.type === "checkbox") as Node;

const view = (patch: Partial<SetupView> = {}): SetupView => {
    return { approved: false, hash: "a".repeat(64), hold: true, running: false, script: "npm ci\n", state: "unapproved", ...patch };
};

const folder = { folderId: "f1", folderPath: "/code/repo" };
const failures: unknown[] = [];
const guarded = async (action: () => Promise<void>): Promise<void> => {
    try {
        await action();
    } catch (error) {
        failures.push(error);
    }
};

const api = {
    acpSetup: vi.fn(async (_folderId: string) => view()),
    acpSetupApprove: vi.fn(async (_folderId: string, _hash: string) => {}),
    acpSetupHold: vi.fn(async (_folderId: string, _hold: boolean) => {}),
    acpSetupRevoke: vi.fn(async (_folderId: string) => {}),
};

/** Lets what the card reads arrive. */
const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    failures.length = 0;
    card = new Node("div");
    vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag), querySelector: () => card });
    vi.stubGlobal("neoreDevice", api);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("the setup-script card", () => {
    it("holds Approve back for a moment, then approves the hash of the text it shows", async () => {
        openSetupPanel(folder, guarded);
        await settle();

        expect(textOf()).toContain("npm ci");
        named("Approve this script").fire("click");
        await vi.advanceTimersByTimeAsync(APPROVE_GUARD_MS - 1);
        named("Approve this script").fire("click");
        await settle();
        expect(api.acpSetupApprove).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        named("Approve this script").fire("click");
        await settle();

        expect(api.acpSetupApprove).toHaveBeenCalledExactlyOnceWith("f1", "a".repeat(64));
    });

    it("draws nothing of a folder whose card was left for another's, and does nothing for its buttons", async () => {
        let answer: (read: SetupView) => void = () => {};

        openSetupPanel(folder, guarded);
        await settle();

        const stale = named("Refresh");

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        api.acpSetup.mockImplementationOnce(async () => await new Promise<SetupView>((resolve) => {
            answer = resolve;
        }));
        openSetupPanel({ folderId: "f2", folderPath: "/code/slow" }, guarded);
        openSetupPanel({ folderId: "f3", folderPath: "/code/other" }, guarded);
        await settle();
        answer(view({ script: "slow\n" }));
        await settle();

        expect(textOf()).toContain("Setup script of /code/other");
        expect(textOf()).not.toContain("slow");

        api.acpSetup.mockClear();
        stale.fire("click");
        await settle();
        expect(api.acpSetup).not.toHaveBeenCalled();
    });

    it("puts the box back when the choice was not saved", async () => {
        api.acpSetup.mockResolvedValue(view({ approved: true, state: "approved" }));
        api.acpSetupHold.mockRejectedValueOnce(new Error("the disk is full"));
        openSetupPanel(folder, guarded);
        await settle();

        box().checked = false;
        box().fire("change");
        await settle();

        expect(box().checked).toBe(true);
        expect(failures).toHaveLength(1);
    });

    it("warns about a script that reads BASH_SOURCE, which is empty when it runs", async () => {
        openSetupPanel(folder, guarded);
        await settle();
        expect(textOf()).not.toContain("BASH_SOURCE");

        // eslint-disable-next-line no-template-curly-in-string -- a shell's variable
        api.acpSetup.mockResolvedValue(view({ script: 'cd "$(dirname "${BASH_SOURCE[0]}")/.."\n' }));
        openSetupPanel(folder, guarded);
        await settle();

        expect(textOf()).toContain("Use $0 instead.");
    });
});
