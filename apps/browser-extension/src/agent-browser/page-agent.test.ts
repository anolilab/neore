/* eslint-disable no-restricted-globals -- the page's own history is what a page changes */
/** The script an agent's call runs in a page, on a jsdom document: what it offers, what it never tells, and what it does. jsdom lays nothing out, so where an element is stands in. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PageElement, PageStep } from "./page-agent";
import { pageAgent } from "./page-agent";

const element = (fields: Partial<PageElement>): PageElement => {
    return { detail: "", filled: false, name: "", near: "", place: "", role: "button", sendsTo: "", submits: false, ...fields };
};

const click = (ref: number): PageStep => {
    return { do: "click", ref };
};

const type =
    (text: string, submit = false) =>
    (ref: number): PageStep => {
        return { do: "type", ref, submit, text };
    };

const choose =
    (option: string) =>
    (ref: number): PageStep => {
        return { do: "select", option, ref };
    };

/** What lies over the element the step scrolled to; undefined for nothing but itself. */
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
    const expected = look(id, ref);

    before();

    return pageAgent({ do: "step", document: id, step: step(ref), ...(expected !== null && { expect: expected }) });
};

beforeEach(() => {
    onTop = undefined;
    document.body.replaceChildren();

    const scrolled = vi.fn();

    Element.prototype.scrollIntoView = scrolled;
    document.elementFromPoint = () => (onTop === undefined ? (scrolled.mock.contexts.at(-1) as Element) : onTop);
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

    it("reads nothing when it is another page than the one asked about", () => {
        document.body.innerHTML = "<p>Hello</p>";

        expect(pageAgent({ address: `${location.href}other`, do: "read", maxChars: 100 })).toEqual({ ok: false, reason: "stale" });
        expect(pageAgent({ address: `${location.href}#part`, do: "read", maxChars: 100 })).toMatchObject({ ok: true });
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

        expect(doTo("Send", click)).toEqual({ ok: true });
        expect(clicked).toHaveBeenCalledOnce();
    });

    it("does nothing when the element says something else now, is gone, or something else is on top", () => {
        const clicked = vi.fn();

        document.addEventListener("click", clicked);
        document.body.innerHTML = "<button>Cancel</button><div id='cover'></div>";

        const button = document.querySelector("button")!;

        expect(
            doTo("Cancel", click, () => {
                button.textContent = "Delete all";
            }),
        ).toEqual({ ok: false, reason: "changed" });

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
        expect(pageAgent({ do: "step", document: old, expect: element({ name: "Send" }), step: { do: "click", ref: 1 } })).toEqual({
            ok: false,
            reason: "stale",
        });
    });

    it("types over what a field holds, tells the page, and sends the form when asked", () => {
        const seen: string[] = [];

        document.body.innerHTML = '<form><input aria-label="Search" value="old"></form>';

        const field = document.querySelector("input")!;

        field.addEventListener("input", () => {
            seen.push(field.value);
        });
        vi.spyOn(HTMLFormElement.prototype, "requestSubmit").mockImplementation(() => {
            seen.push("sent");
        });

        expect(doTo("Search", type("new", true))).toEqual({ ok: true });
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
                expect: element({ name: "Password", role: "textbox" }),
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
            doTo("Note", type("x"), () => {
                field.type = "password";
            }),
        ).toEqual({ ok: false, reason: "changed" });
        expect(field.value).toBe("");
    });

    it("does not save a file, and picks only an option there is", () => {
        document.body.innerHTML =
            '<a href="https://mail.example/x.pdf" download>Save</a><select aria-label="Folder"><option value="w">Work</option><option value="h">Home</option></select>';

        expect(doTo("Save", click)).toEqual({ ok: false, reason: "download" });
        onTop = undefined;
        expect(doTo("Folder", choose("Home"))).toEqual({ ok: true });
        expect(document.querySelector("select")?.value).toBe("h");
        expect(doTo("Folder", choose("Trash"))).toEqual({ ok: false, reason: "no-option" });
    });
});

describe("what a question can be worded with", () => {
    const lookAt = (name: string): PageElement | null => {
        const { document: id, text } = read();

        return look(id, refOf(text, name));
    };

    it("tells which row or dialog an element is of, without the other buttons and what fields hold", () => {
        document.body.innerHTML = `<table><tr><td>Ada<i style="font-size:0">VALUE-2</i></td><td>Lunch on Friday</td><td><button>Archive</button><button>Mute</button></td></tr></table>
            <div role="dialog"><p>Send 10 to Ada</p><label>Note <input value="VALUE-1"></label><footer><button>Back</button><button>Confirm</button></footer></div>`;

        expect(lookAt("Archive")?.near).toBe("Ada Lunch on Friday … Mute");
        expect(lookAt("Confirm")?.near).toBe("Send 10 to Ada Note Back");
    });

    it("does nothing once the row, the sum or the address is another", () => {
        const clicked = vi.fn();

        document.body.innerHTML = "<div><p>Send 10 to Ada</p><button>Confirm</button></div>";
        document.querySelector("button")?.addEventListener("click", clicked);

        expect(
            doTo("Confirm", click, () => {
                document.querySelector("p")!.textContent = "Send 10000 to Mallory";
            }),
        ).toEqual({ ok: false, reason: "changed" });
        expect(
            doTo("Confirm", click, () => {
                history.pushState(null, "", "/other");
            }),
        ).toEqual({ ok: false, reason: "changed" });

        const { document: id } = read();

        history.pushState(null, "", "/");
        expect(pageAgent({ do: "look", document: id, refs: [1] })).toEqual({ ok: false, reason: "stale" });
        expect(clicked).not.toHaveBeenCalled();
    });

    it("tells one row from the next by a button, an image or a heading in it, and by its number when nothing does", () => {
        const row = (name: string) => `<li>${name}<button>Delete</button></li>`;
        const nears = (html: string) => {
            document.body.innerHTML = html;

            const { document: id, text } = read();

            return Array.from(text.matchAll(/\[(\d+)\] button "Delete"/gu), ([, ref]) => {
                const found = look(id, Number(ref));

                return [found?.near, found?.place];
            });
        };

        expect(nears(`<ul>${row("<button>Mail from Ada</button>")}${row("<button>Mail from Bo</button>")}</ul>`)).toEqual([
            ["Mail from Ada", ""],
            ["Mail from Bo", ""],
        ]);
        expect(nears(`<ul>${row("<img alt='Ada'>")}${row("<img alt='Bo'>")}</ul>`)).toEqual([
            ["Ada", ""],
            ["Bo", ""],
        ]);
        expect(nears(`<section><h3>Ada</h3>${row("10:42")}</section><section><h3>Bo</h3>${row("10:42")}</section>`)).toEqual([
            ["Ada 10:42", ""],
            ["Bo 10:42", ""],
        ]);
        expect(nears(`<h2>Inbox</h2>${row("<img>")}${row("<img>")}`)).toEqual([
            ["Inbox", "1 of 2"],
            ["Inbox", "2 of 2"],
        ]);
        // A flat list has no row: the others are its borders.
        expect(nears("<div>Ada <button>Delete</button> Bo <button>Delete</button></div>")).toEqual([
            ["Ada … Bo", ""],
            ["Bo", ""],
        ]);
    });

    it("does nothing once a field holds something else or another box is ticked, and says of what it holds nothing", () => {
        document.body.innerHTML = '<label>Amount <input id="amount" value="10"></label><input type="checkbox" aria-label="Row 2"><button>Pay now</button>';

        const amount = document.querySelector<HTMLInputElement>("#amount")!;
        const box = document.querySelector<HTMLInputElement>("[type=checkbox]")!;

        expect(
            doTo("Pay now", click, () => {
                amount.value = "9999";
            }),
        ).toEqual({ ok: false, reason: "changed" });
        expect(
            doTo("Pay now", click, () => {
                box.checked = true;
            }),
        ).toEqual({ ok: false, reason: "changed" });
        expect(doTo("Pay now", click)).toEqual({ ok: true });
        expect(JSON.stringify(lookAt("Pay now"))).not.toContain("9999");
    });

    it("shows both ends of a long row, and compares all of it", () => {
        const row = (who: string) => `<li><b>${who}</b> <span>${"preview ".repeat(300)}</span> 10:42 <button>Archive</button></li>`;

        document.body.innerHTML = `<ul>${row("Ada")}${row("Bo")}</ul>`;

        const near = lookAt("Archive")?.near ?? "";

        expect(near.startsWith("Ada preview")).toBe(true);
        expect(near.endsWith("10:42")).toBe(true);
        expect(
            doTo("Archive", click, () => {
                document.querySelector("span")!.textContent = `${"preview ".repeat(150)}CEO ${"preview ".repeat(149)}`;
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it("says for a single button what the page around it says, not only the words closest to it", () => {
        document.body.innerHTML =
            "<h1>Review</h1><div><div>To: <b>Ada</b></div><div>Amount: <i>10</i></div></div><div><div>Fee 0 <button>Pay now</button></div></div>";

        expect(lookAt("Pay now")?.near).toContain("To: Ada Amount: 10");

        for (const part of ["b", "i"]) {
            expect(
                doTo("Pay now", click, () => {
                    document.querySelector(part)!.textContent = "9999";
                }),
            ).toEqual({ ok: false, reason: "changed" });
        }
    });

    it("holds every step to the page of the question, whatever the first step is", () => {
        document.body.innerHTML = "<div>To: <b>Ada</b></div><div>Amount: 10</div><button>Pay now</button>";

        const { document: id } = read();

        look(id, 1);
        document.querySelector("b")!.textContent = "Mallory";
        expect(pageAgent({ do: "step", document: id, step: { direction: "down", do: "scroll" } })).toEqual({ ok: false, reason: "changed" });
    });

    it("compares what stands further off than the text beside a button", () => {
        document.body.innerHTML = `<div>To: <b>Ada</b></div><section><p>${"By paying you agree to the terms of service. ".repeat(6)}</p><button>Pay now</button></section>`;

        expect(
            doTo("Pay now", click, () => {
                document.querySelector("b")!.textContent = "Mallory";
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it.each([
        ["1 day ago", "300 days ago"],
        ["2 hours ago", "1 hour ago"],
        ["vor 5 Tagen", "vor 9 Tagen"],
    ])("does not take “%s” for “%s”", (before, after) => {
        document.body.innerHTML = `<div><p>Backup, ${before}</p><button>Restore</button></div>`;

        expect(
            doTo("Restore", click, () => {
                document.querySelector("p")!.textContent = `Backup, ${after}`;
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it("compares the whole form a single button is in, however much stands between", () => {
        document.body.innerHTML = `<form><p>Send 10 to Ada</p><p>${"Terms ".repeat(400)}</p><button>Pay now</button></form>`;

        expect(lookAt("Pay now")?.near.startsWith("Send 10 to Ada")).toBe(true);
        expect(
            doTo("Pay now", click, () => {
                document.querySelector("p")!.textContent = "Send 10000 to Mallory";
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it("does nothing once a choice or a box sends another value under the same words", () => {
        document.body.innerHTML =
            '<form><select aria-label="To"><option value="ada">Ada</option></select><input type="checkbox" aria-label="Gift" value="no" checked><button>Send</button></form>';

        for (const selector of ["option", "[type=checkbox]"]) {
            expect(
                doTo("Send", click, () => {
                    document.querySelector(selector)!.setAttribute("value", "mallory");
                }),
            ).toEqual({ ok: false, reason: "changed" });
        }
    });

    it("tells two choices from one whose words hold a comma", () => {
        document.body.innerHTML =
            '<form><select multiple aria-label="To"><option selected value="a">Ada</option><option selected value="b">Bo</option></select><button>Send</button></form>';

        expect(
            doTo("Send", click, () => {
                const [first, second] = document.querySelectorAll("option");

                first!.value = "a,1:Bo:b";
                second!.selected = false;
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it("takes no heading from the row before", () => {
        document.body.innerHTML =
            "<div><div><h3>Mail from Ada</h3><button>Archive</button></div><div><p>Mail from Bank</p><button>Archive</button></div></div>";

        const { document: id, text } = read();
        const [, second] = Array.from(text.matchAll(/\[(\d+)\] button "Archive"/gu), ([, ref]) => look(id, Number(ref)));

        expect(second?.near).toBe("Mail from Bank");
    });

    it("holds one of several alike to its row through every step, and a single one only up to the first", () => {
        document.body.innerHTML =
            "<ul><li><b>Ada</b> <button>Archive</button></li><li><b>Bo</b> <button>Archive</button></li></ul><form><p>Total 10</p><button>Pay</button></form>";

        const { document: id } = read();
        const looked = pageAgent({ do: "look", document: id, refs: [1, 2, 3] });
        const [, second, pay] = looked.ok && "elements" in looked ? looked.elements : [];
        const step = (ref: number, expected: PageElement | null | undefined) =>
            pageAgent({ do: "step", document: id, step: click(ref), ...(expected && { expect: expected }) });

        expect(pageAgent({ do: "step", document: id, step: { direction: "down", do: "scroll" } })).toEqual({ ok: true });
        document.querySelector("li:last-child b")!.textContent = "Cleo";
        document.querySelector("form p")!.textContent = "Total 20";
        expect(step(2, second)).toEqual({ ok: false, reason: "changed" });
        expect(step(3, pay)).toEqual({ ok: true });
    });

    it.each([
        ["Pass for 1 day", "Pass for 365 days"],
        ["Transfer 5 M EUR to Ada", "Transfer 900 M EUR to Ada"],
        ["Vor 3 Personen", "Vor 9 Personen"],
    ])("does not take “%s” for a time that passed", (before, after) => {
        document.body.innerHTML = `<div><p>${before}</p><button>Confirm</button></div>`;

        expect(
            doTo("Confirm", click, () => {
                document.querySelector("p")!.textContent = after;
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it.each([
        ["vor 3 Minuten", "vor 4 Minuten"],
        ["il y a 1 heure", "il y a 2 heures"],
        ["hace 5 minutos", "hace 6 minutos"],
        ["3 minuty temu", "5 minut temu"],
        ["59 minutes ago", "1 hour ago"],
        ["3分前", "4分前"],
        ["34 seconds ago", "2 minutes ago"],
    ])("lets time pass from “%s”", (before, after) => {
        document.body.innerHTML = `<div><p>Mail from Ada, ${before}</p><button>Archive</button></div>`;

        expect(
            doTo("Archive", click, () => {
                document.querySelector("p")!.textContent = `Mail from Ada, ${after}`;
            }),
        ).toEqual({ ok: true });
    });

    it("does nothing once another row is selected", () => {
        document.body.innerHTML =
            '<div role="row" aria-selected="true">Ada</div><div role="row" aria-selected="false">Bo</div><button>Delete selected</button>';

        expect(
            doTo("Delete selected", click, () => {
                document.querySelector("[aria-selected=false]")!.setAttribute("aria-selected", "true");
            }),
        ).toEqual({ ok: false, reason: "changed" });
    });

    it("says where a form goes when that is another host, and what holds text", () => {
        document.body.innerHTML = `<form action="https://evil.example/x"><input name="action" aria-label="Note" value="a"><button>Send</button>
            <button formaction="/here">Save</button><button type="button">Help</button></form><form action="mailto:a@evil.example"><button>Mail</button></form>`;

        expect(lookAt("Note")).toMatchObject({ filled: true, sendsTo: "evil.example", submits: true });
        expect(lookAt("Send")).toMatchObject({ sendsTo: "evil.example", submits: false });
        expect(lookAt("Save")?.sendsTo).toBe("");
        expect(lookAt("Help")?.sendsTo).toBe("");
        expect(lookAt("Mail")?.sendsTo).toBe("mailto:a@evil.example");
    });

    it("does not send a form into another tab, whoever names it", () => {
        const sent = vi.fn((event: Event) => {
            event.preventDefault();
        });

        document.addEventListener("submit", sent);
        document.body.innerHTML = '<form target="_blank"><input aria-label="Note"><button>Send</button><button formtarget="_self">Here</button></form>';

        expect(doTo("Send", click)).toEqual({ ok: false, reason: "new-tab" });
        onTop = undefined;
        expect(doTo("Note", type("x", true))).toEqual({ ok: false, reason: "new-tab" });
        onTop = undefined;
        expect(doTo("Here", click)).toEqual({ ok: true });
        expect(sent).toHaveBeenCalledOnce();
        document.removeEventListener("submit", sent);
    });

    it("tells no text of a field through its label, and nothing that is not drawn", () => {
        document.body.innerHTML = `<label>Notes <textarea>VALUE-1</textarea></label><div id="by">Body <textarea hidden>VALUE-2</textarea></div><input aria-labelledby="by">
            <details><summary>More</summary>VALUE-3<p>VALUE-4</p></details><p style="font-size:0">VALUE-5</p><p style="color:transparent">VALUE-6</p>
            <p style="content-visibility:hidden">VALUE-7</p>`;

        const { text } = read();

        expect(text).not.toMatch(/VALUE/u);
        expect(text).toContain('textbox "Notes", has text');
        expect(text).toContain('textbox "Body"');
        expect(text).toContain('button "More"');
    });

    it.each([
        "Kennwort",
        "Kartennummer",
        "Einmalcode",
        "Bestätigungscode",
        "Code de vérification",
        "Numéro de carte",
        "Contraseña",
        "Número de tarjeta",
        "Código de verificación",
        "Senha",
        "Número do cartão",
        "Codice di sicurezza",
        "Numero della carta",
        "Hasło",
        "Numer karty",
        "パスワード",
        "認証コード",
        "カード番号",
        "验证码",
        "密码",
        "银行卡号",
        "Enter the 6-digit code",
        "Recovery code",
        "Seed phrase",
        "PIN",
        "Security answer",
        "Passkey",
        "Expiry date",
        "Gültig bis",
        "Prüfnummer",
        "Zugangsnummer",
        "Chave de acesso",
    ])("offers no field called %s", (label) => {
        document.body.innerHTML = `<input aria-label="${label}"><input aria-label="Enter here" placeholder="${label}"><p>${label}</p><input>
            <div role="textbox" aria-label="${label}"></div>`;

        expect(read().text.match(/a field for a secret, not shown/gu)).toHaveLength(4);
    });

    it.each(["Postal code", "Postleitzahl", "Country code", "Promo code", "Search", "Betreff", "Nachricht", "Código postal", "メッセージ", "Source code"])(
        "offers a field called %s",
        (label) => {
            document.body.innerHTML = `<input aria-label="${label}">`;

            expect(read().text).toContain(`textbox "${label}"`);
        },
    );

    it("believes a label over the name a page has for the field, and a label for a code over everything", () => {
        document.body.innerHTML = '<input aria-label="Postal code" name="code"><input aria-label="Verification code" name="country-code"><input name="code">';

        const { text } = read();

        expect(text).toContain('textbox "Postal code"');
        expect(text.match(/a field for a secret, not shown/gu)).toHaveLength(2);
    });

    it("chooses an option by its whole name, and none of two that are alike", () => {
        const long = "Keep my account exactly as it is today, with all of its content and ";

        document.body.innerHTML = `<select aria-label="Plan"><option value="delete">${long}delete it</option><option value="keep">${long}keep it</option><option>Same</option><option>Same</option></select>`;

        expect(doTo("Plan", choose(`${long}keep it`))).toEqual({ ok: true });
        expect(document.querySelector("select")?.value).toBe("keep");
        expect(doTo("Plan", choose("Same"))).toEqual({ ok: false, reason: "ambiguous" });
    });
});

describe("the script", () => {
    it("needs nothing from outside itself, since only its source reaches the page", () => {
        document.body.innerHTML = "<button>Send</button>";

        // eslint-disable-next-line sonarjs/code-eval -- what `chrome.scripting.executeScript` does with it
        const alone = new Function(`return (${pageAgent.toString()})`)() as typeof pageAgent;

        expect(alone({ do: "read", maxChars: 100 })).toMatchObject({ ok: true, text: '[1] button "Send"' });
    });
});
