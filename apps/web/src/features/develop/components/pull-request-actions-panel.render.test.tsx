/** The edit dialog keeps what was typed after a refusal, closes after an unconfirmed answer, and says what happened on the panel; the reviewer and revert actions follow the same rules. */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PullRequestActionsPanel from "./pull-request-actions-panel";

const { available, edit, labelsAndReviewers, maintainerEdits, options, pending, revert } = vi.hoisted(() => {
    return {
        available: vi.fn((_report: unknown, _key: string) => true),
        edit: vi.fn(),
        labelsAndReviewers: vi.fn(),
        maintainerEdits: vi.fn(),
        options: { labels: [{ color: null, name: "bug" }], people: ["ada", "grace"] },
        pending: { current: false, revert: false },
        revert: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ value }: { value: number }) => <>{value}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en", number: String }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: String.raw,
        plural: (value: number, forms: { one: string; other: string }) => (value === 1 ? forms.one : forms.other).split("#").join(String(value)),
    };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return {
        isHostCapabilityAvailable: available,
    };
});

vi.mock("../lib/use-pull-request-actions", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/use-pull-request-actions")>()),
        usePullRequestActions: () => {
            return {
                edit: { isPending: pending.current, mutateAsync: edit },
                labelsAndReviewers: { isPending: pending.current, mutateAsync: labelsAndReviewers },
                maintainerEdits: { isPending: pending.current, mutateAsync: maintainerEdits },
                revert: { isPending: pending.revert, mutateAsync: revert },
            };
        },
    };
});

// The list opens only where a browser lays it out: the dialog's story drives the real one. Here a field holds the names.
vi.mock("./chips-combobox", () => {
    return {
        default: ({ label, onChange, value }: { label: string; onChange: (value: string[]) => void; value: string[] }) => (
            <input aria-label={label} onChange={(event) => onChange(event.target.value.split(","))} value={value.join(",")} />
        ),
    };
});

vi.mock("../lib/use-issues", () => {
    return {
        useIssueFilterOptions: () => {
            return { data: options };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return {
                edit: String,
                write: (outcome: { reason?: string | null; status: string }) => `The host answered ${outcome.status}: ${outcome.reason ?? ""}`,
            };
        },
    };
});

/** A press as a person makes it: the pointer goes down and up over the element, and the click lands. */
const pressButton = (element: HTMLElement): void => {
    fireEvent.pointerDown(element);
    fireEvent.mouseDown(element);
    fireEvent.pointerUp(element);
    fireEvent.mouseUp(element);
    fireEvent.click(element);
};

/** Typing as a person does: the field takes focus, its value changes, and it loses focus again. */
const typeInto = (element: HTMLElement, value: string): void => {
    fireEvent.focus(element);
    fireEvent.change(element, { target: { value } });
    fireEvent.blur(element);
};

const ADDRESS = { number: 7, repository: "octo/hello" } as const;
/** The comparison the page shows: an edit is held to one, and refused without it. */
const SEEN = { baseBranch: "main", baseSha: "base1", headSha: "head1" };
/** The labels and reviewers the page shows. */
const LISTS = { labels: ["old"], reviewers: ["grace"] };
const CHANGED_ON_HOST = /changed on GitHub while you were editing/;
const SHORTENED_NOTE = /now shortens this description/;
const HOST_ERROR_ANSWER = /The host answered host_error/;
const UNSENT_NOTE = /The description was not saved: GitHub shortened it/;

const withTitle = (title: string) => (
    <PullRequestActionsPanel
        host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
        pull={{ address: ADDRESS as never, body: "The description", bodyTruncated: false, expected: SEEN, ...LISTS, stale: false, state: "open", title }}
    />
);

const panel = (
    bodyTruncated = false,
    body = "The description",
    noun = "pull request",
    state: "closed" | "merged" | "open" = "open",
    maxReviewers = 15,
    stale = false,
) => (
    <PullRequestActionsPanel
        host={{ capabilities: {} as never, label: "GitHub", maxReviewers, noun }}
        pull={{ address: ADDRESS as never, body, bodyTruncated, expected: SEEN, ...LISTS, stale, state, title: "Old title" }}
    />
);

const renderPanel = (...args: Parameters<typeof panel>) => render(panel(...args));

/** Adds `name` in the field called `field`, as picking it from the list does. */
const pick = async (field: string, name: string) => {
    const input: HTMLInputElement = await screen.findByRole("textbox", { name: field });

    typeInto(input, `${input.value},${name}`);
};

/** Opens the edit dialog and types a new title, so Save has a change to send. */
/** The panel on a page the host serves with this title and description, cut short or not. */
const hostPage = (title: string, body: string, bodyTruncated: boolean) => (
    <PullRequestActionsPanel
        host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
        pull={{ address: ADDRESS as never, body, bodyTruncated, expected: SEEN, ...LISTS, stale: false, state: "open", title }}
    />
);

const typeNewTitle = async () => {
    pressButton(screen.getByRole("button", { name: "Edit title and description" }));

    const title = await screen.findByLabelText("Title");

    typeInto(title, "New title");
};

beforeEach(() => {
    available.mockReset();
    available.mockReturnValue(true);
    edit.mockReset();
    labelsAndReviewers.mockReset();
    maintainerEdits.mockReset();
    revert.mockReset();
    pending.current = false;
    pending.revert = false;
});

describe("PullRequestActionsPanel edit dialog", () => {
    it("offers no edit, and sends none, while the page it would start from is not confirmed current", async () => {
        const view = renderPanel();

        await typeNewTitle();

        // A refresh was refused while the dialog was open: Save waits, and the typed text stays.
        view.rerender(panel(false, "The description", "pull request", "open", 15, true));

        expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
        expect(edit).not.toHaveBeenCalled();
    });

    it("sends the text a changed field started from, and keeps the typed title when the host reports it changed since", async () => {
        renderPanel();

        await typeNewTitle();
        edit.mockResolvedValueOnce({ status: "changed" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith({ expected: SEEN, original: { title: "Old title" }, title: "New title" });
        });
        expect(await screen.findByText(CHANGED_ON_HOST)).toBeTruthy();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
    });

    it("sends the head, base branch and base commit the page shows when Save is pressed, so a push during the edit does not strand it", async () => {
        const seen = SEEN;
        const at = (expected: typeof seen) => (
            <PullRequestActionsPanel
                host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
                pull={{
                    address: ADDRESS as never,
                    body: "The description",
                    bodyTruncated: false,
                    ...LISTS,
                    expected,
                    stale: false,
                    state: "open",
                    title: "Old title",
                }}
            />
        );
        const view = render(at(seen));

        await typeNewTitle();
        view.rerender(at({ ...seen, headSha: "head2" }));
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith({ expected: { ...seen, headSha: "head2" }, original: { title: "Old title" }, title: "New title" });
        });
    });

    it("sends only the field that still differs when the host already holds the typed title", async () => {
        const view = render(withTitle("Old title"));

        pressButton(screen.getByRole("button", { name: "Edit title and description" }));
        typeInto(await screen.findByLabelText("Title"), "New title");
        typeInto(await screen.findByLabelText("Description"), "My description");
        // Another editor saved the same new title: the dialog treats the title as settled and offers no choice.
        view.rerender(withTitle("New title"));
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith({ body: "My description", expected: SEEN, original: { body: "The description" } });
        });
    });

    it("says inside the dialog why Save waits, and describes Save by that line", async () => {
        const view = renderPanel();

        await typeNewTitle();

        expect(screen.queryByText("Saving waits for the latest state of this pull request.")).toBeNull();

        view.rerender(panel(false, "The description", "pull request", "open", 15, true));

        const line = screen.getByText("Saving waits for the latest state of this pull request.");

        expect(line.getAttribute("role")).toBe("status");
        expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-describedby")).toBe(line.id);
    });

    it("keeps the typed title and holds Save when a refresh brings another title for the field being edited, until the editor chooses", async () => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        view.rerender(withTitle("Their title"));

        expect(screen.getByText(CHANGED_ON_HOST)).toBeTruthy();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");

        const save = screen.getByRole("button", { name: "Save" });

        expect(save.getAttribute("aria-disabled")).toBe("true");
        pressButton(save);
        expect(edit).not.toHaveBeenCalled();

        // Keeping the typed text is the editor's own confirmation: Save is open again, and writes it.
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Keep my text" }));

        expect(screen.queryByText(CHANGED_ON_HOST)).toBeNull();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");

        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        });
    });

    it("moves focus to the title when a refresh settles the conflict while a choice holds focus, and leaves focus alone elsewhere", async () => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        view.rerender(withTitle("Their title"));

        const choice = screen.getByRole("button", { name: "Keep my text" });

        act(() => {
            choice.focus();
        });
        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        expect(document.activeElement).toBe(choice);

        // The host's text now equals the draft: the conflict is gone and the choice with it.
        view.rerender(withTitle("New title"));

        expect(screen.queryByText(CHANGED_ON_HOST)).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        expect(document.activeElement).toBe(screen.getByLabelText("Title"));

        // Focus the editor placed elsewhere is not taken.
        view.rerender(withTitle("Their title again"));
        expect(screen.getByText(CHANGED_ON_HOST)).toBeTruthy();

        const description = screen.getByLabelText("Description");

        act(() => {
            description.focus();
        });
        view.rerender(withTitle("New title"));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        expect(document.activeElement).toBe(description);
    });

    it("loads the host's newer text into the field when the editor chooses it, and then has nothing to save", async () => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        view.rerender(withTitle("Their title"));
        pressButton(screen.getByRole("button", { name: "Use the latest text" }));

        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Their title");

        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(screen.queryByLabelText("Title")).toBeNull();
        });
        expect(edit).not.toHaveBeenCalled();
    });

    it("keeps the description the editor changed when only the title changed on the host and the editor takes the host's title", async () => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        view.rerender(withTitle("Their title"));
        pressButton(screen.getByRole("button", { name: "Use the latest text" }));

        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Their title");
        // The host never changed the description: the editor's own text is not a choice to give up.
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");

        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ body: "My description" }));
        });
    });

    it("keeps the typed description on screen, locked, and saves only the title when it outgrew the host's limit under the open dialog and the editor keeps their text", async () => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        // The description grew past the host's limit while the dialog was open: the host now sends a cut preview, and refuses any write that carries a body.
        view.rerender(panel(true, "Their cut preview"));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));

        const description = screen.getByLabelText("Description") as HTMLTextAreaElement;

        expect(description.value).toBe("My description");
        expect(description.readOnly).toBe(true);

        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        });
    });

    it("holds Save and never sends the description when text was appended to a description at the display limit under the open dialog", async () => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        // The text the host shows is the same cut-off text as before, but the host now flags it as cut short.
        view.rerender(panel(true, "The description"));

        expect(screen.getByText(SHORTENED_NOTE)).toBeTruthy();

        const save = screen.getByRole("button", { name: "Save" });

        expect(save.getAttribute("aria-disabled")).toBe("true");
        pressButton(save);
        expect(edit).not.toHaveBeenCalled();

        // The title can still go alone; the typed description stays on screen, read-only, and is not sent, and the confirmation says so.
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Keep my text" }));

        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledTimes(1);
        });
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        expect(await screen.findByText("Saved the title on GitHub. The description was not saved.")).toBeTruthy();
        expect(screen.queryByText("Saved on GitHub.")).toBeNull();
    });

    it("keeps the dialog open, with the typed description and a notice, and writes nothing, when Save has only a description the host will not take", async () => {
        const view = renderPanel();

        pressButton(screen.getByRole("button", { name: "Edit title and description" }));
        typeInto(await screen.findByLabelText("Description"), "My description");
        view.rerender(panel(true, "Their cut preview"));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert", { name: "" })).toBeTruthy();
        expect(screen.getByText(UNSENT_NOTE)).toBeTruthy();
        expect(edit).not.toHaveBeenCalled();
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");
        expect(screen.getByLabelText("Title")).toBeTruthy();
    });

    it("keeps the dialog open with the notice after the title went and the typed description did not, until the editor closes it", async () => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        view.rerender(panel(true, "Their cut preview"));
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Keep my text" }));
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText(UNSENT_NOTE)).toBeTruthy();
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");

        // The title is saved: a second Save has nothing to write and does not send it again.
        pressButton(screen.getByRole("button", { name: "Save" }));
        expect(edit).toHaveBeenCalledTimes(1);

        pressButton(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => {
            expect(screen.queryByLabelText("Title")).toBeNull();
        });
    });

    it.each([
        ["the answer to the title write is unconfirmed", () => edit.mockResolvedValueOnce({ status: "unconfirmed" })],
        ["the reply to the title write is lost", () => edit.mockRejectedValueOnce(new Error("network"))],
    ])("keeps the dialog open with the typed description when %s, since the description was never in the request", async (_name, arrange) => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        view.rerender(panel(true, "Their cut preview"));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));
        arrange();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText(UNSENT_NOTE)).toBeTruthy();
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");
        expect(screen.getByText("Not confirmed")).toBeTruthy();
        // The warning about the title is in the dialog itself, beside the unsent-description notice: the panel behind it is covered while it stays open.
        expect(within(screen.getByRole("dialog")).getAllByRole("alert").length).toBeGreaterThanOrEqual(2);
    });

    it("describes the title and the description by the save warnings that concern them", async () => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        view.rerender(panel(true, "Their cut preview"));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));
        edit.mockResolvedValueOnce({ status: "unconfirmed" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await screen.findByText(UNSENT_NOTE);

        const alerts = within(screen.getByRole("dialog")).getAllByRole("alert");
        const unsentAlert = alerts.find((alert) => alert.id.endsWith("-body-unsent")) as HTMLElement;
        const unconfirmed = alerts.find((alert) => alert.id.endsWith("-title-unconfirmed")) as HTMLElement;

        expect(unsentAlert).toBeTruthy();
        expect(unconfirmed).toBeTruthy();
        expect(screen.getByLabelText("Description").getAttribute("aria-describedby")).toContain(unsentAlert.id);
        expect(screen.getByLabelText("Title").getAttribute("aria-describedby")).toContain(unconfirmed.id);
    });

    it("keeps the dialog open with the typed title and an error when the host could not be reached for a pre-check", async () => {
        edit.mockResolvedValueOnce({ status: "host_error" });
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findAllByText(HOST_ERROR_ANSWER)).not.toHaveLength(0);
        expect(screen.queryByText("Not confirmed")).toBeNull();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
    });

    it("refuses to save, and sends nothing, when the page names no base commit to hold the edit to", async () => {
        render(
            <PullRequestActionsPanel
                host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
                pull={{ address: ADDRESS as never, body: "The description", bodyTruncated: false, ...LISTS, stale: false, state: "open", title: "Old title" }}
            />,
        );

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(
            await screen.findAllByText("Could not confirm which version of this pull request you are editing. Reload the page and try again."),
        ).not.toHaveLength(0);
        expect(edit).not.toHaveBeenCalled();
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
    });

    it("keeps the typed description when the editor takes the host's newer title after keeping the description of a cut-short one", async () => {
        const cut = (title: string) => (
            <PullRequestActionsPanel
                host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
                pull={{
                    address: ADDRESS as never,
                    body: "Their cut preview",
                    bodyTruncated: true,
                    ...LISTS,
                    expected: SEEN,
                    ...LISTS,
                    stale: false,
                    state: "open",
                    title,
                }}
            />
        );
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        // The host cut the description short and changed the title: the editor keeps their own text for both.
        view.rerender(cut("Their title"));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));

        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");

        // The title changes on the host again: the editor takes the host's title, and the description conflict is not asked again.
        view.rerender(cut("Their newer title"));
        pressButton(screen.getByRole("button", { name: "Use the latest text" }));

        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Their newer title");
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My description");
    });

    it("replaces a draft kept only for copying with the host's description when the host shortens it and the editor takes the latest text", async () => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        // The host cut the description short: the editor keeps their text, which stays on screen for copying only.
        view.rerender(hostPage("Their title", "Their cut preview", true));
        pressButton(screen.getByRole("button", { name: "Keep my text" }));

        // The host then shortens the description to something that fits, and changes the title again: the editor takes the host's text.
        view.rerender(hostPage("Their newer title", "Their short description", false));
        pressButton(screen.getByRole("button", { name: "Use the latest text" }));

        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Their short description");

        typeInto(screen.getByLabelText("Title"), "Final title");
        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "Final title" }));
        });
        expect(edit).toHaveBeenCalledTimes(1);
    });

    describe("a description locked as cut short that the host then returns in full", () => {
        /** Typed text kept for copying on a locked description, then the host shortens the description to fit, with the same title. */
        const recovered = async () => {
            const view = render(withTitle("Old title"));

            await typeNewTitle();
            typeInto(screen.getByLabelText("Description"), "My description");
            view.rerender(hostPage("Their title", "Their cut preview", true));
            pressButton(screen.getByRole("button", { name: "Keep my text" }));

            expect((screen.getByLabelText("Description") as HTMLTextAreaElement).readOnly).toBe(true);

            // The title did not change again: only the description is back in full.
            view.rerender(hostPage("Their title", "Their short description", false));

            return view;
        };

        it("asks which text stays, and holds Save back, even though the title has no conflict", async () => {
            await recovered();

            expect(screen.getByText("Changed on GitHub")).toBeTruthy();
            expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
            expect(edit).not.toHaveBeenCalled();
        });

        it("unlocks the field with the host's text when the editor takes the latest text, so the copy-only draft is never sent", async () => {
            await recovered();
            pressButton(screen.getByRole("button", { name: "Use the latest text" }));

            const description = screen.getByLabelText("Description") as HTMLTextAreaElement;

            expect(description.readOnly).toBe(false);
            expect(description.value).toBe("Their short description");
            expect(screen.queryByText("Changed on GitHub")).toBeNull();
        });

        it("unlocks the field with the preserved draft when the editor keeps their text, and sends it only from then on", async () => {
            await recovered();
            pressButton(screen.getByRole("button", { name: "Keep my text" }));

            const description = screen.getByLabelText("Description") as HTMLTextAreaElement;

            expect(description.readOnly).toBe(false);
            expect(description.value).toBe("My description");
            expect(edit).not.toHaveBeenCalled();

            edit.mockResolvedValueOnce({ status: "ok" });
            pressButton(screen.getByRole("button", { name: "Save" }));

            await waitFor(() => {
                expect(edit).toHaveBeenCalledWith(expect.objectContaining({ body: "My description", title: "New title" }));
            });
        });
    });

    it("sends the title alone, with no conflict, when the description becomes cut short and only the title was edited", async () => {
        const view = renderPanel();

        await typeNewTitle();
        view.rerender(panel(true, "The description"));

        expect(screen.queryByText(SHORTENED_NOTE)).toBeNull();

        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        });
    });

    it("shows the host's preview, locked and unsent, when the description outgrew the host's limit and the editor takes the latest text", async () => {
        const view = renderPanel();

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "My description");
        view.rerender(panel(true, "Their cut preview"));
        pressButton(screen.getByRole("button", { name: "Use the latest text" }));

        const description = screen.getByLabelText("Description") as HTMLTextAreaElement;

        expect(description.readOnly).toBe(true);
        expect(description.value).toBe("Their cut preview");

        edit.mockResolvedValueOnce({ status: "ok" });
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        });
    });

    it.each(["Keep my text", "Use the latest text"])("moves focus to the title, which stays, when the editor activates %s", async (choice) => {
        const view = render(withTitle("Old title"));

        await typeNewTitle();
        view.rerender(withTitle("Their title"));

        const button = screen.getByRole("button", { name: choice });

        button.focus();
        pressButton(button);

        expect(screen.queryByRole("button", { name: choice })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
        expect(document.activeElement).toBe(screen.getByLabelText("Title"));
    });

    it("does not open the edit dialog from a page whose refresh was refused", () => {
        renderPanel(false, "The description", "pull request", "open", 15, true);

        expect(screen.getByRole("button", { name: "Edit title and description" }).getAttribute("aria-disabled")).toBe("true");
    });

    it("keeps the dialog open with the typed title when the host refuses the edit", async () => {
        edit.mockResolvedValueOnce({ reason: "Not allowed", status: "rejected" });
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        // The reason shows in the dialog and on the panel, so the person sees it whichever they look at.
        expect(await screen.findAllByText("The host answered rejected: Not allowed")).not.toHaveLength(0);
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
    });

    it("closes the dialog and says it is not confirmed when the answer never came back", async () => {
        edit.mockResolvedValueOnce({ status: "unconfirmed" });
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText("Not confirmed")).toBeTruthy();
        await waitFor(() => {
            expect(screen.queryByLabelText("Title")).toBeNull();
        });
    });

    it("keeps the dialog open when the server refused the request before any host call", async () => {
        edit.mockRejectedValueOnce(Object.assign(new Error("bad"), { code: "BAD_REQUEST" }));
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findAllByText("Not changed")).not.toHaveLength(0);
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("New title");
    });

    it("says the edit was saved and closes the dialog when the host took it", async () => {
        edit.mockResolvedValueOnce({ status: "ok" });
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText("Saved on GitHub.")).toBeTruthy();
        await waitFor(() => {
            expect(screen.queryByLabelText("Title")).toBeNull();
        });
    });
});

describe("PullRequestActionsPanel late answers", () => {
    it("keeps the title typed while a save was pending, and closes only the text that save sent", async () => {
        let answer: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const pendingSave = new Promise<{ status: string }>((resolve) => {
            answer = resolve;
        });

        edit.mockImplementationOnce(async () => await pendingSave);
        renderPanel();

        await typeNewTitle();
        pressButton(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => {
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
        });
        // Text typed while the save waits is a newer draft than the one it sent.
        typeInto(screen.getByLabelText("Title"), "Newer title");

        await act(async () => {
            answer({ status: "ok" });
            await pendingSave;
        });

        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Newer title");
    });
});

describe("PullRequestActionsPanel cut-short description", () => {
    it("makes the description read-only and saves only the title", async () => {
        edit.mockResolvedValueOnce({ status: "ok" });
        renderPanel(true);

        await typeNewTitle();

        const description = screen.getByLabelText("Description") as HTMLTextAreaElement;

        expect(description.readOnly).toBe(true);
        typeInto(description, "Rewritten");
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledTimes(1);
        });
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
    });
});

describe("PullRequestActionsPanel description comparison", () => {
    it("does not send a description that only differs by line endings", async () => {
        edit.mockResolvedValueOnce({ status: "ok" });
        renderPanel(false, "one\r\ntwo");

        await typeNewTitle();
        typeInto(screen.getByLabelText("Description"), "one\ntwo");
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledTimes(1);
        });
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ title: "New title" }));
    });
});

describe("PullRequestActionsPanel capability", () => {
    it("does not offer the edit when the host does not declare it", () => {
        available.mockReturnValue(false);
        renderPanel();

        expect(screen.queryByRole("button", { name: "Edit title and description" })).toBeNull();
    });

    it("offers reviewers only on an open request, labels on any, and a revert only on a merged one, each by its own capability", () => {
        const view = renderPanel(false, "d", "pull request", "open");

        expect(screen.getByRole("button", { name: "Labels and reviewers" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Revert" })).toBeNull();

        view.rerender(panel(false, "d", "pull request", "merged"));
        expect(screen.getByRole("button", { name: "Labels" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Revert" })).toBeTruthy();

        available.mockImplementation((_report, key) => key === "pullRequest.edit");
        view.rerender(panel(false, "d", "pull request", "merged"));
        expect(screen.queryByRole("button", { name: "Revert" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Labels" })).toBeNull();
    });

    it("offers the reviewers alone where the host has no labels to edit", () => {
        available.mockImplementation((_report, key) => key !== "labels.edit");
        renderPanel();

        expect(screen.getByRole("button", { name: "Reviewers" })).toBeTruthy();
    });

    it("keeps the panel and its answer when a refetch takes the last capability away", async () => {
        available.mockImplementation((_report, key) => key === "labels.edit");
        labelsAndReviewers.mockResolvedValueOnce({ notApplied: [], status: "ok" });
        const view = renderPanel();

        pressButton(screen.getByRole("button", { name: "Labels" }));
        await pick("Labels", "bug");
        pressButton(screen.getByRole("button", { name: "Save" }));
        available.mockReturnValue(false);
        view.rerender(panel(false, "d", "pull request", "merged"));

        expect(await screen.findByText("Saved on GitHub.")).toBeTruthy();
    });
});

describe("PullRequestActionsPanel while saving", () => {
    it("keeps the fields read-only and shows the progress cue", async () => {
        const view = renderPanel();

        await typeNewTitle();
        pending.current = true;
        // A new render of the panel reads the pending flag.
        view.rerender(panel());

        expect((screen.getByLabelText("Title") as HTMLInputElement).readOnly).toBe(true);
        expect((screen.getByLabelText("Description") as HTMLTextAreaElement).readOnly).toBe(true);
        expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    });
});

describe("PullRequestActionsPanel naming", () => {
    it("names the region after the host's request noun", () => {
        renderPanel(false, "The description", "merge request");

        expect(screen.getByRole("region", { name: "Merge request" })).toBeTruthy();
    });
});

describe("PullRequestActionsPanel title comparison", () => {
    it("sends only the description when the title differs by a space", async () => {
        edit.mockResolvedValueOnce({ status: "ok" });
        renderPanel();

        pressButton(screen.getByRole("button", { name: "Edit title and description" }));
        typeInto(await screen.findByLabelText("Title"), "Old title ");
        typeInto(screen.getByLabelText("Description"), "New description");
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(edit).toHaveBeenCalledTimes(1);
        });
        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ body: "New description" }));
    });

    it("sends nothing when only a space was added to the title", async () => {
        renderPanel();

        pressButton(screen.getByRole("button", { name: "Edit title and description" }));
        typeInto(await screen.findByLabelText("Title"), "Old title ");
        pressButton(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(screen.queryByLabelText("Title")).toBeNull();
        });
        expect(edit).not.toHaveBeenCalled();
    });
});

describe("PullRequestActionsPanel validation notes", () => {
    it("announces an empty title and links it to the field", async () => {
        renderPanel();

        pressButton(screen.getByRole("button", { name: "Edit title and description" }));

        const title = await screen.findByLabelText("Title");

        typeInto(title, "  ");

        const note = screen.getByRole("alert");

        expect(note.textContent).toContain("needs a title");
        expect(title.getAttribute("aria-invalid")).toBe("true");
        expect(title.getAttribute("aria-describedby")).toBe(note.id);
    });
});

describe("PullRequestActionsPanel labels and reviewers", () => {
    const change = async () => {
        pressButton(screen.getByRole("button", { name: "Labels and reviewers" }));
        await pick("Labels", "bug");
        await pick("Reviewers", "ada");
        pressButton(screen.getByRole("button", { name: "Save" }));
    };

    it("sends every change of the dialog in one request, and only what differs", async () => {
        labelsAndReviewers.mockResolvedValueOnce({ labels: ["old", "bug"], notApplied: [], reviewers: ["grace", "ada"], status: "ok" });
        renderPanel();
        await change();

        expect(await screen.findByText("Saved on GitHub.")).toBeTruthy();
        expect(labelsAndReviewers.mock.calls).toEqual([[{ addLabels: ["bug"], addReviewers: ["ada"], removeLabels: [], removeReviewers: [] }]]);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("names what the host did not take, with its reason, and does not call it unchanged", async () => {
        labelsAndReviewers.mockResolvedValueOnce({ labels: ["bug"], notApplied: ["ada"], refusal: "Not a member", reviewers: [], status: "ok" });
        renderPanel();
        await change();

        expect(await screen.findByText("GitHub did not take these: ada. It says: Not a member")).toBeTruthy();
        expect(screen.getByText("Not all of it was changed")).toBeTruthy();
    });

    it("keeps the dialog open with the new lists when the host refuses", async () => {
        labelsAndReviewers.mockResolvedValueOnce({ reason: "Cannot review", status: "rejected" });
        renderPanel();
        await change();

        expect(await screen.findAllByText("The host answered rejected: Cannot review")).not.toHaveLength(0);
        expect((screen.getByRole("textbox", { name: "Reviewers" }) as HTMLInputElement).value).toBe("grace,ada");
    });

    it("shows the server's own reason when it refuses a login before any host call", async () => {
        labelsAndReviewers.mockRejectedValueOnce(Object.assign(new Error('"ghost!" is not a valid login'), { code: "BAD_REQUEST" }));
        renderPanel();
        await change();

        expect(await screen.findAllByText('"ghost!" is not a valid login')).not.toHaveLength(0);
    });

    it("has nothing to save until something differs, and no more reviewers than the host takes at once", async () => {
        renderPanel(false, "The description", "pull request", "open", 0);
        pressButton(screen.getByRole("button", { name: "Labels and reviewers" }));

        const save = await screen.findByRole("button", { name: "Save" });

        expect(save.getAttribute("aria-disabled")).toBe("true");

        await pick("Reviewers", "ada");

        expect(screen.getByRole("alert").textContent).toBe("Request at most 0 reviewers at a time.");
        expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
    });
});

describe("PullRequestActionsPanel maintainer edits", () => {
    const forked = (allowed: boolean | undefined) => (
        <PullRequestActionsPanel
            host={{ capabilities: {} as never, label: "GitHub", maxReviewers: 15, noun: "pull request" }}
            pull={{
                address: ADDRESS as never,
                body: "",
                ...LISTS,
                bodyTruncated: false,
                ...LISTS,
                ...(allowed !== undefined && { maintainerEdits: allowed }),
                state: "open",
                title: "t",
            }}
        />
    );

    it("shows what the host has, offers it for a fork's branch alone, and says why a change was refused", async () => {
        maintainerEdits.mockResolvedValueOnce({ reason: "Only its author can.", status: "rejected" });

        const view = render(forked(undefined));

        expect(screen.queryByRole("switch")).toBeNull();

        view.rerender(forked(true));

        const toggle = screen.getByRole("switch", { name: "Let maintainers push to this branch" });

        expect(toggle.getAttribute("aria-checked")).toBe("true");
        pressButton(toggle);
        expect(await screen.findByText("The host answered rejected: Only its author can.")).toBeTruthy();
        expect(maintainerEdits).toHaveBeenCalledWith(false);
        // It moves only when the host says so.
        expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
});

describe("PullRequestActionsPanel revert", () => {
    const pressRevert = async () => {
        pressButton(screen.getByRole("button", { name: "Revert" }));
        pressButton(await screen.findByRole("button", { name: "Open revert" }));
    };

    // The client has no web origin to compare with; it keeps plain https links, and the server has already refused any off-origin one.
    it("names the host's noun in the confirmation and links to the new request on the host", async () => {
        revert.mockResolvedValueOnce({ number: 8, repository: "octo/hello", status: "ok", url: "https://github.com/octo/hello/pull/8" });
        renderPanel(false, "d", "merge request", "merged");

        pressButton(screen.getByRole("button", { name: "Revert" }));
        expect(await screen.findByText("Open a revert of this merge request?")).toBeTruthy();
        pressButton(screen.getByRole("button", { name: "Open revert" }));

        expect(await screen.findByText("Opened a revert merge request on GitHub.")).toBeTruthy();
        expect(revert).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("link", { name: "Open the revert merge request on GitHub" }).getAttribute("href")).toBe("https://github.com/octo/hello/pull/8");
    });

    it("shows no link when the returned address is not an https one", async () => {
        revert.mockResolvedValueOnce({ number: 8, repository: "octo/hello", status: "ok", url: "ftp://example.test/octo/hello/pull/8" });
        renderPanel(false, "d", "pull request", "merged");

        await pressRevert();

        expect(await screen.findByText("Opened a revert pull request on GitHub.")).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();
    });

    it("shows the host's reason when it refuses, with no link and no success", async () => {
        revert.mockResolvedValueOnce({ reason: "Already reverted", status: "rejected" });
        renderPanel(false, "d", "pull request", "merged");

        await pressRevert();

        expect(await screen.findByText("The host answered rejected: Already reverted")).toBeTruthy();
        expect(screen.getByText("Not changed")).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();
    });

    it("says it is not confirmed when the answer never came back", async () => {
        revert.mockResolvedValueOnce({ status: "unconfirmed" });
        renderPanel(false, "d", "pull request", "merged");

        await pressRevert();

        expect(await screen.findByText("Not confirmed")).toBeTruthy();
        expect(screen.queryByText("Opened a revert pull request on GitHub.")).toBeNull();
    });

    it("shows the progress cue and disables the button while the revert is pending", () => {
        pending.revert = true;
        renderPanel(false, "d", "pull request", "merged");

        expect((screen.getByRole("button", { name: "Reverting…" }) as HTMLButtonElement).disabled).toBe(true);
    });
});
