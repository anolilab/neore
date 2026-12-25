/** The script an agent's call runs in a page, on a jsdom document: what it offers, what it never tells, and what it does. jsdom lays nothing out, so where an element is stands in. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PageElement, PageStep } from "./page-agent";
import { pageAgent } from "./page-agent";

let onTop: Element | null | undefined;

const read = (maxChars = 10_000) => {
    const answer = pageAgent({ do: "read", maxChars });

    if (!answer.ok || !("text" in answer)) {
        throw new Error("not read");
    }

    return answer;
};

const refOf = (text: string, name: string): number => Number(new RegExp(String.raw`\[(\d+)\] \w+ "${name}"`, "u").exec(text)?.[1]);

const look = (document_: string, ref: number): PageElement | null => {
    const answer = pageAgent({ do: "look", document: document_, refs: [ref] });

    return answer.ok && "elements" in answer ? (answer.elements[0] ?? null) : null;
};

/** One step on the element of that name, as the person was shown it. */
const doTo = (name: string, step: (ref: number) => PageStep, before: () => void = () => {}) => {
    const { document: id, text } = read();
    const ref = refOf(text, name);
    const expect_ = look(id, ref) ?? undefined;

    before();

    return pageAgent({ do: "step", document: id, step: step(ref), ...(expect_ && { expect: expect_ }) });
};

beforeEach(() => {
    onTop = undefined;
    document.body.innerHTML = "";
    document.elementFromPoint = () => (onTop === undefined ? document.activeElement : onTop);
    Element.prototype.scrollIntoView = vi.fn(function scrolled(this: Element) {
        onTop ??= this;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 10, 10));
});

describe("reading a page", () => {
    it("gives its text in order, with a number before each element that can be used", () => {
        document.title = "Inbox";
        document.body.innerHTML = `<h1>Inbox</h1><p>Two <b>new</b> messages</p><nav><a href="https://mail.example/sent">Sent</a></nav>
            <ul><li>From Ada</li></ul><button>Reply</button><label for="to">To</label><input id="to" value="ada@example.com">
            <label><input type="checkbox" checked> Mark read</label><select aria-label="Folder"><option>Work</option><option>Home</option></select>`;

        const { text, title } = read();

        expect(title).toBe("Inbox");
        expect(text.split("\n")).toEqual([
            "# Inbox",
            "Two new messages",
            '[1] link "Sent"',
            "- From Ada",
            '[2] button "Reply"',
            "To",
            '[3] textbox "To", has text',
            '[4] checkbox "Mark read", on',
            "Mark read",
            '[5] listbox "Folder", options: Work | Home',
        ]);
    });

    it("never tells what a field holds, and leaves out what is hidden, framed or a secret", () => {
        document.body.innerHTML = `
            <input aria-label="Name" value="VALUE-1"><textarea aria-label="Draft">VALUE-2</textarea><div contenteditable="true" aria-label="Body">VALUE-3</div>
            <input type="password" value="VALUE-4"><input autocomplete="one-time-code" value="VALUE-5"><input aria-label="Card number" value="VALUE-6">
            <input type="file" aria-label="Attach"><input type="hidden" value="VALUE-7"><input aria-label="Code" value="VALUE-8">
            <input disabled aria-label="Fixed" value="VALUE-9"><p style="display:none">VALUE-10</p><p aria-hidden="true">VALUE-11</p>
            <iframe srcdoc="VALUE-12"></iframe><script>VALUE_13</script><input aria-label="Postal code" value="VALUE-14">`;

        // jsdom does not work it out from the attribute.
        Object.defineProperty(document.querySelector("[contenteditable]"), "isContentEditable", { value: true });

        const { text } = read();

        expect(text).not.toMatch(/VALUE/u);
        expect(text).toContain('textbox "Name"');
        expect(text).toContain('textbox "Postal code"');
        expect(text.match(/a field for a secret, not shown/gu)).toHaveLength(5);
        expect(text).not.toMatch(/Card number|Attach|"Code"/u);
    });

    it("stops at its limit", () => {
        document.body.innerHTML = "<p>word word word</p>".repeat(50);

        expect(read(100).text.length).toBeLessThan(140);
    });
});

describe("a step", () => {
    it("clicks the element that was shown", () => {
        const clicked = vi.fn();

        document.body.innerHTML = "<button>Send</button>";
        document.querySelector("button")?.addEventListener("click", clicked);

        expect(doTo("Send", (ref) => ({ do: "click", ref }))).toEqual({ ok: true });
        expect(clicked).toHaveBeenCalledOnce();
    });

    it("does nothing when the element says something else now, is gone, or something else is on top", () => {
        const clicked = vi.fn();

        document.addEventListener("click", clicked);
        document.body.innerHTML = "<button>Cancel</button><div id='cover'></div>";

        const button = document.querySelector("button")!;
        const click = (ref: number): PageStep => ({ do: "click", ref });

        expect(doTo("Cancel", click, () => (button.textContent = "Delete all"))).toEqual({ ok: false, reason: "changed" });

        button.textContent = "Cancel";
        onTop = document.querySelector("#cover");
        expect(doTo("Cancel", click)).toEqual({ ok: false, reason: "covered" });
        expect(doTo("Cancel", click, () => button.remove())).toEqual({ ok: false, reason: "changed" });
        expect(clicked).not.toHaveBeenCalled();
        document.removeEventListener("click", clicked);
    });

    it("does nothing with the numbers of an earlier reading", () => {
        document.body.innerHTML = "<button>Send</button>";

        const { document: old } = read();

        read();
        expect(pageAgent({ do: "step", document: old, expect: { detail: "", name: "Send", role: "button" }, step: { do: "click", ref: 1 } })).toEqual({
            ok: false,
            reason: "stale",
        });
    });

    it("types over what a field holds, tells the page, and sends the form when asked", () => {
        const seen: string[] = [];

        document.body.innerHTML = '<form><input aria-label="Search" value="old"></form>';

        const field = document.querySelector("input")!;
        const form = document.querySelector("form")!;

        field.addEventListener("input", () => seen.push(field.value));
        form.requestSubmit = () => seen.push("sent");

        expect(doTo("Search", (ref) => ({ do: "type", ref, submit: true, text: "new" }))).toEqual({ ok: true });
        expect(seen).toEqual(["new", "sent"]);
    });

    it("cannot name a secret field, however it is asked", () => {
        document.body.innerHTML = '<button>Next</button><input type="password" aria-label="Password">';

        const { document: id } = read();

        expect(look(id, 2)).toBeNull();
        expect(
            pageAgent({
                do: "step",
                document: id,
                expect: { detail: "", name: "Password", role: "textbox" },
                step: { do: "type", ref: 2, submit: false, text: "x" },
            }),
        ).toEqual({
            ok: false,
            reason: "changed",
        });
    });

    it("refuses a field that became one for a secret since it was shown", () => {
        document.body.innerHTML = '<input aria-label="Note">';

        const field = document.querySelector("input")!;

        expect(
            doTo(
                "Note",
                (ref) => ({ do: "type", ref, submit: false, text: "x" }),
                () => (field.type = "password"),
            ),
        ).toEqual({ ok: false, reason: "changed" });
        expect(field.value).toBe("");
    });

    it("does not save a file, and picks only an option there is", () => {
        document.body.innerHTML =
            '<a href="https://mail.example/x.pdf" download>Save</a><select aria-label="Folder"><option value="w">Work</option><option value="h">Home</option></select>';

        expect(doTo("Save", (ref) => ({ do: "click", ref }))).toEqual({ ok: false, reason: "download" });
        onTop = undefined;
        expect(doTo("Folder", (ref) => ({ do: "select", option: "Home", ref }))).toEqual({ ok: true });
        expect(document.querySelector("select")?.value).toBe("h");
        expect(doTo("Folder", (ref) => ({ do: "select", option: "Trash", ref }))).toEqual({ ok: false, reason: "no-option" });
    });
});

describe("the script", () => {
    it("needs nothing from outside itself, since only its source reaches the page", () => {
        document.body.innerHTML = "<button>Send</button>";

        // eslint-disable-next-line no-new-func, sonarjs/code-eval -- what `chrome.scripting.executeScript` does with it
        const alone = new Function(`return (${pageAgent.toString()})`)() as typeof pageAgent;

        expect(alone({ do: "read", maxChars: 100 })).toMatchObject({ ok: true, text: '[1] button "Send"' });
    });
});
