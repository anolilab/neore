/** Submitting a review waits for the verdict and summary saves still in flight. */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import ReviewPanel from "./review-panel";

const HEAD_SHA = "a".repeat(40);
const CHOOSE_APPROVE_AGAIN = /Choose Approve again/;
const BASE_NOTE = /The base of this pull request is not confirmed/;

const { account, discard, draftState, setReview, submit } = vi.hoisted(() => {
    return {
        account: { userId: "user" },
        discard: vi.fn(async () => {
            return { status: "ok" };
        }),
        // The draft the panel reads: the commit it was last saved on.
        draftState: { body: "Looks fine", comments: [] as { id: string }[], commitId: "a".repeat(40), gone: false, verdict: "comment" },
        setReview: vi.fn(),
        submit: vi.fn(async () => {
            return { reviewUrl: "https://example.com/review/1", status: "ok" };
        }),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ value }: { value: number }) => <>{value}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return {
        hostCapabilityOf: () => {
            return { degradation: "none", supported: true };
        },
        isHostCapabilityAvailable: () => true,
    };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return {
                deleteComment: { mutateAsync: vi.fn() },
                discard: { mutateAsync: discard },
                saveComment: { mutateAsync: vi.fn() },
                setReview: { mutateAsync: setReview },
            };
        },
        useReviewActions: () => {
            return { submit: { isPending: false, mutateAsync: submit } };
        },
        useReviewDraft: () => {
            return {
                data: draftState.gone
                    ? undefined
                    : { body: draftState.body, comments: draftState.comments, commitId: draftState.commitId, submitting: false, verdict: draftState.verdict },
            };
        },
    };
});

vi.mock("../lib/session-live", () => {
    return { isSessionUnder: (user: string | undefined, grant: number) => user === account.userId && grant === 0 };
});

vi.mock("../lib/use-develop", () => {
    return {
        useDevelopGrant: () => 0,
        useDevelopUser: () => account.userId,
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

describe("ReviewPanel", () => {
    it("posts the review only after the verdict just chosen is stored", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // The tsconfig lib predates `Promise.withResolvers`.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));

        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // The save has not answered: the stored verdict is still the old one, so nothing may be posted yet.
        expect(submit).not.toHaveBeenCalled();

        storeVerdict({ status: "ok" });

        await waitFor(() => {
            expect(submit).toHaveBeenCalledTimes(1);
        });

        // The post carries the comparison the reviewer confirmed, so the server can refuse it after a retarget with the same head, and the
        // account that confirmed it, so the server can refuse it if it resumes under another sign-in.
        expect(submit).toHaveBeenCalledWith({
            confirmedBy: "user",
            expected: { baseBranch: "main", baseSha: "base1", headSha: HEAD_SHA },
            grant: 0,
            stillOpen: expect.any(Function),
        });
    });

    it("does not carry an approval given on an earlier commit to the new head: it shows as unchosen and Submit posts nothing until approved again", async () => {
        const user = userEvent.setup();

        draftState.verdict = "approve";
        draftState.commitId = "b".repeat(40);
        submit.mockClear();

        try {
            render(
                <ReviewPanel
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="base1"
                    capabilities={{ groups: [] } as never}
                    headSha={HEAD_SHA}
                    hostLabel="GitHub"
                    requestNoun="pull request"
                />,
            );

            expect((screen.getByRole("radio", { name: "Approve" }) as HTMLInputElement).getAttribute("aria-checked")).not.toBe("true");
            expect(screen.getByRole("note").textContent).toContain("earlier version of this change");

            await user.click(screen.getByRole("button", { name: "Submit review" }));

            const notices = await screen.findAllByText(CHOOSE_APPROVE_AGAIN);

            expect(notices.length).toBeGreaterThan(1);
            expect(submit).not.toHaveBeenCalled();
        } finally {
            draftState.verdict = "comment";
            draftState.commitId = "a".repeat(40);
        }
    });

    it("saves a summary typed over an approval from an earlier commit without naming a verdict, so a newer verdict is not cleared", async () => {
        const user = userEvent.setup();

        draftState.verdict = "approve";
        draftState.commitId = "b".repeat(40);
        setReview.mockClear();
        setReview.mockResolvedValue({ status: "ok" });

        try {
            render(
                <ReviewPanel
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="base1"
                    capabilities={{ groups: [] } as never}
                    headSha={HEAD_SHA}
                    hostLabel="GitHub"
                    requestNoun="pull request"
                />,
            );

            await user.clear(screen.getByLabelText("Summary"));
            await user.type(screen.getByLabelText("Summary"), "Edited summary");
            await user.tab();

            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(1);
            });
            expect(setReview.mock.calls[0]?.[0]).not.toHaveProperty("verdict");
        } finally {
            draftState.verdict = "comment";
            draftState.commitId = "a".repeat(40);
        }
    });

    it("posts nothing when the verdict could not be stored", async () => {
        const user = userEvent.setup();

        let fail: () => void = () => {};

        // The save is still in flight when Submit is pressed: once it has failed, the panel shows why, and what is stored is what is posted.
        setReview.mockImplementation(
            async () =>
                await new Promise<{ status: string }>((resolve) => {
                    fail = () => {
                        resolve({ status: "failed" });
                    };
                }),
        );
        submit.mockClear();

        render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        await user.click(screen.getByRole("radio", { name: "Request changes" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));

        await waitFor(() => {
            expect(setReview).toHaveBeenCalled();
        });
        await act(async () => {
            fail();
        });
        await screen.findByRole("alert");

        expect(submit).not.toHaveBeenCalled();
    });

    it("posts nothing when an earlier queued save failed, though a later one behind it stored", async () => {
        const user = userEvent.setup();

        const answers: ((outcome: { status: string }) => void)[] = [];

        setReview.mockReset();
        setReview.mockImplementation(
            async () =>
                await new Promise<{ status: string }>((resolve) => {
                    answers.push(resolve);
                }),
        );
        submit.mockClear();

        render(
            <ReviewPanel
                address={{ number: 8, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        // A verdict save that has not answered, a summary save queued behind it by the blur, and the review submitted while both wait.
        await user.click(screen.getByRole("radio", { name: "Request changes" }));
        await user.clear(screen.getByLabelText("Summary"));
        await user.type(screen.getByLabelText("Summary"), "New summary");
        await user.tab();
        await user.click(screen.getByRole("button", { name: "Submit review" }));

        await waitFor(() => {
            expect(answers).toHaveLength(1);
        });
        await act(async () => {
            answers[0]?.({ status: "failed" });
        });
        await waitFor(() => {
            expect(answers).toHaveLength(2);
        });
        await act(async () => {
            answers[1]?.({ status: "ok" });
        });

        // The summary stored, but the verdict chosen first did not: what is stored is not what the reviewer confirmed, and they are told.
        await screen.findByRole("alert");
        expect(submit).not.toHaveBeenCalled();
    });

    it("refuses locally, and calls no action, when the page names no base commit", async () => {
        const user = userEvent.setup();

        setReview.mockReset();
        submit.mockClear();

        render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha=""
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        await user.click(screen.getByRole("button", { name: "Submit review" }));

        const alert = await screen.findByRole("alert");

        // The refusal says the base is unconfirmed, not that the reviewer should check GitHub for a review that may have gone out.
        expect(alert.textContent).toContain("The base of this pull request is not confirmed. Reload the page, then submit again.");
        expect(alert.textContent).not.toContain("Check on GitHub");
        expect(submit).not.toHaveBeenCalled();
        expect(setReview).not.toHaveBeenCalled();
    });

    it("tells the reviewer the base is not confirmed, not that a refresh is under way, when the held Submit has no base commit to go on", () => {
        render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha=""
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
                stale
            />,
        );

        const note = screen.getByText(BASE_NOTE);

        expect(note.getAttribute("role")).toBe("status");
        expect(note.textContent).toContain("The base of this pull request is not confirmed. Reload the page");
        expect(note.textContent).not.toContain("Submitting waits");
        expect(screen.getByRole("button", { name: "Submit review" }).getAttribute("aria-describedby")).toBe(note.id);
    });

    it("holds Submit review and posts nothing while the page it was written on is not confirmed current", async () => {
        const user = userEvent.setup();

        setReview.mockReset();
        submit.mockClear();

        render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
                stale
            />,
        );

        const button = screen.getByRole("button", { name: "Submit review" });
        const line = screen.getByText("Submitting waits for the latest state of this pull request.");

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.getAttribute("aria-describedby")).toBe(line.id);

        await user.click(button);
        await Promise.resolve();

        expect(submit).not.toHaveBeenCalled();
    });

    it("posts nothing when a refresh starts while the verdict just chosen is still saving", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const panel = (stale: boolean) => (
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
                stale={stale}
            />
        );
        const { rerender } = render(panel(false));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // The header refresh starts while the save is pending: the page now blocks submitting.
        rerender(panel(true));
        screen.getByText("Submitting waits for the latest state of this pull request.");

        // The save answers; the held submit continues on promise steps alone, which the act drains before it returns.
        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        expect(submit).not.toHaveBeenCalled();
    });

    it("posts nothing, and asks for a look at the new version, when the head moves on while the verdict just chosen is still saving", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const panel = (headSha: string) => (
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={headSha}
                hostLabel="GitHub"
                requestNoun="pull request"
            />
        );
        const { rerender } = render(panel(HEAD_SHA));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // A push, and a header refresh that succeeded (so the page is not stale), finish while the save is pending.
        rerender(panel("b".repeat(40)));

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        expect(submit).not.toHaveBeenCalled();
        expect(screen.getByText("This change was updated while your review was saving. Look over the new version, then submit again.")).toBeTruthy();
    });

    it("posts nothing when the panel is removed while the verdict just chosen is still saving", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const { unmount } = render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // An account or grant change removes the panel while the save is pending.
        unmount();

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        expect(submit).not.toHaveBeenCalled();
    });

    const queueSummaryBehindVerdict = async () => {
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const { unmount } = render(
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        // A verdict save is in flight, and the summary typed after it queues a second save behind it (on blur).
        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Typed after the verdict" } });
        fireEvent.blur(screen.getByRole("textbox"));

        return {
            answer: async () => {
                await act(async () => {
                    storeVerdict({ status: "ok" });
                    await stored;
                });
            },
            unmount,
        };
    };

    it("still writes the summary queued behind a verdict save when the reviewer switches to another pull request under the same account and grant", async () => {
        const { answer, unmount } = await queueSummaryBehindVerdict();

        // Another pull request replaces this panel: the account and its grant are the same.
        unmount();
        render(
            <ReviewPanel
                address={{ number: 8, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );
        await answer();

        // The queued save goes to the draft of the pull request it was typed on, so the summary is there when the reviewer comes back.
        expect(setReview).toHaveBeenCalledTimes(2);
        expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Typed after the verdict", number: 7 }));
        expect(setReview.mock.lastCall?.[0]).not.toHaveProperty("verdict");
        expect(submit).not.toHaveBeenCalled();
    });

    it("does not write a save that was queued behind another one when the panel is gone and another account is signed in", async () => {
        const { answer, unmount } = await queueSummaryBehindVerdict();

        unmount();
        account.userId = "other";
        await answer();

        // The queued save would write the old account's summary under the account signed in now.
        expect(setReview).toHaveBeenCalledTimes(1);

        account.userId = "user";
    });

    it.each([
        ["the base branch", { baseBranch: "release", baseSha: "base1" }],
        ["the base commit", { baseBranch: "main", baseSha: "base2" }],
    ])("posts nothing, and asks for a look at the new version, when %s changes under the same head while the verdict is still saving", async (_name, moved) => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const panel = (base: { baseBranch: string; baseSha: string }) => (
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch={base.baseBranch}
                baseSha={base.baseSha}
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />
        );
        const { rerender } = render(panel({ baseBranch: "main", baseSha: "base1" }));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // A retarget with the same head, and a header refresh that succeeded (so the page is not stale), finish while the save is pending.
        rerender(panel(moved));

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        expect(submit).not.toHaveBeenCalled();
        expect(screen.getByText("This change was updated while your review was saving. Look over the new version, then submit again.")).toBeTruthy();
    });

    it("does not save the typed summary over another account's draft when the account changes while the first save is in flight", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        submit.mockClear();

        const panel = () => (
            <ReviewPanel
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="base1"
                capabilities={{ groups: [] } as never}
                headSha={HEAD_SHA}
                hostLabel="GitHub"
                requestNoun="pull request"
            />
        );
        const { rerender } = render(panel());

        // Typed text the box never lost focus on, then a verdict that starts the first save, then the submit that waits for it.
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Typed after the last save");
        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // Another account takes over the session while that save is in flight.
        account.userId = "other";
        rerender(panel());

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        // The resumed submit would call the save again with the old account's summary: it writes nothing, and posts nothing.
        expect(setReview).toHaveBeenCalledTimes(1);
        expect(submit).not.toHaveBeenCalled();

        account.userId = "user";
    });

    const panelOf = (number: number) => (
        <ReviewPanel
            address={{ number, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="base1"
            capabilities={{ groups: [] } as never}
            headSha={HEAD_SHA}
            hostLabel="GitHub"
            requestNoun="pull request"
        />
    );

    it("sends no deletion when another account signs in while the discard waits for an earlier save", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        discard.mockClear();

        const { rerender } = render(panelOf(7));

        // A verdict save is in flight, and the reviewer confirms the discard behind it.
        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        await user.click(screen.getByRole("button", { name: "Discard" }));
        await user.click(screen.getByRole("button", { name: "Discard the review" }));

        // Another account takes over the session while the discard waits.
        account.userId = "other";
        rerender(panelOf(7));

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        expect(discard).not.toHaveBeenCalled();

        account.userId = "user";
    });

    it("deletes nothing when a discard is confirmed while a save is paused and the browser is offline, and a later reconnect does not delete the draft", async () => {
        const user = userEvent.setup();

        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const stored = new Promise<{ status: string }>((resolve) => {
            storeVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementation(async () => await stored);
        discard.mockClear();

        render(panelOf(8));

        // A verdict save is paused (offline), and the reviewer confirms the discard behind it.
        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

        try {
            await user.click(screen.getByRole("button", { name: "Discard" }));
            await user.click(screen.getByRole("button", { name: "Discard the review" }));

            expect(discard).not.toHaveBeenCalled();

            // The connection returns and the paused save resumes: the refused discard is not run with it.
            online.mockReturnValue(true);
            await act(async () => {
                storeVerdict({ status: "ok" });
                await stored;
            });

            expect(discard).not.toHaveBeenCalled();
        } finally {
            online.mockRestore();
        }
    });

    it("runs the saves of one pull request in order across panels, so the newer text is the one left when the older save answers last", async () => {
        const user = userEvent.setup();

        let answerOlder: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const older = new Promise<{ status: string }>((resolve) => {
            answerOlder = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await older).mockResolvedValue({ status: "ok" });

        // The reviewer types, leaves for another pull request while that save is out, comes back, and types again.
        const view = render(panelOf(21));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Older text");
        await user.tab();
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        view.unmount();

        render(panelOf(21));
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Newer text");
        await user.tab();
        await act(async () => {
            await Promise.resolve();
        });

        // The newer save waits for the older one: it is not sent beside it, where it could be answered first and then replaced.
        expect(setReview).toHaveBeenCalledTimes(1);

        await act(async () => {
            answerOlder({ status: "ok" });
            await older;
        });
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(2);
        });

        expect(setReview.mock.calls.map(([sent]) => sent.body)).toEqual(["Older text", "Newer text"]);
    });

    it("does not write a queued save when the account changed after the panel last rendered, and the panel is still mounted", async () => {
        const { answer, unmount } = await queueSummaryBehindVerdict();

        // The session moves on without this panel rendering again: its own last render still names the account it started under.
        account.userId = "other";
        await answer();

        expect(setReview).toHaveBeenCalledTimes(1);

        unmount();
        account.userId = "user";
    });

    it("tells the reviewer in its own words, not the raw reason, when the post resumed under another account", async () => {
        const user = userEvent.setup();

        setReview.mockReset();
        submit.mockResolvedValueOnce({ reason: "RAW ENGLISH REASON FROM THE ACTION", status: "account_changed" } as never);

        const view = render(panelOf(22));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Typed");
        setReview.mockResolvedValue({ status: "ok" });
        await user.click(screen.getByRole("button", { name: "Submit review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("You were signed in to another account when you confirmed this review. Nothing was posted.");
        expect(alert.textContent).not.toContain("RAW ENGLISH REASON");

        view.unmount();
    });

    it("says the connection ended, not that another account signed in, when the grant of the same account ended before the post", async () => {
        const user = userEvent.setup();

        setReview.mockReset();
        submit.mockResolvedValueOnce({ reason: "RAW ENGLISH REASON FROM THE ACTION", status: "grant_ended" } as never);

        const view = render(panelOf(24));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Typed");
        setReview.mockResolvedValue({ status: "ok" });
        await user.click(screen.getByRole("button", { name: "Submit review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Your connection ended before this review was posted. Nothing was posted.");
        expect(alert.textContent).not.toContain("another account");
        expect(alert.textContent).not.toContain("RAW ENGLISH REASON");

        view.unmount();
    });

    it("posts nothing while a save left by an earlier panel of the same pull request is still queued, even though this panel saved nothing", async () => {
        const user = userEvent.setup();

        let answerEarlier: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const earlier = new Promise<{ status: string }>((resolve) => {
            answerEarlier = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await earlier).mockResolvedValue({ status: "ok" });
        submit.mockClear();

        const { unmount: leaveEarlier } = render(panelOf(25));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Summary typed before leaving");
        await user.tab();
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        leaveEarlier();

        // The same pull request is opened again: the new panel has saved nothing, but the earlier panel's summary is still being stored.
        const { unmount: leaveLater } = render(panelOf(25));

        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await act(async () => {
            await Promise.resolve();
        });

        expect(submit).not.toHaveBeenCalled();

        await act(async () => {
            answerEarlier({ status: "ok" });
            await earlier;
        });
        await waitFor(() => {
            expect(submit).toHaveBeenCalledTimes(1);
        });

        leaveLater();
    });

    it("does not overwrite a newer summary queued by a reopened panel when a submit abandoned after the reopen resumes", async () => {
        const user = userEvent.setup();

        let answerEarlier: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const earlier = new Promise<{ status: string }>((resolve) => {
            answerEarlier = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await earlier).mockResolvedValue({ status: "ok" });
        submit.mockClear();

        const { unmount: leaveFirst } = render(panelOf(27));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Typed before leaving");
        await user.tab();
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        // A submit with newer, unsaved text waits behind that save, and the panel it began in is then left.
        // The text is in the box without the box holding the focus (dictation, autofill), so no blur saves it before the submit does, and this is the
        // submit that finds it unsaved. A box that kept the focus would be blurred by the next frame once the submit locks it, and that blur saves it again.
        // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot set a text without focusing the box
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Text of the abandoned submit" } });
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await act(async () => {
            await Promise.resolve();
        });
        leaveFirst();

        const { unmount: leaveSecond } = render(panelOf(27));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Newer text of the reopened panel");
        await user.tab();
        await act(async () => {
            answerEarlier({ status: "ok" });
            await earlier;
        });
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(2);
        });
        await act(async () => {
            await Promise.resolve();
        });

        // The abandoned submit queues nothing: the reopened panel's text is the last one saved, and nothing is posted.
        expect(setReview.mock.calls.map(([sent]) => sent.body)).toEqual(["Typed before leaving", "Newer text of the reopened panel"]);
        expect(submit).not.toHaveBeenCalled();

        leaveSecond();
    });

    it("saves typed text without a verdict, so the one stored after the queued saves stays, not the one the render the submit began in held", async () => {
        const user = userEvent.setup();

        let answerEarlier: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const earlier = new Promise<{ status: string }>((resolve) => {
            answerEarlier = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await earlier).mockResolvedValue({ status: "ok" });
        submit.mockClear();

        try {
            const { unmount: leaveEarlier } = render(panelOf(26));

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "Typed before leaving");
            await user.tab();
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(1);
            });
            leaveEarlier();

            const { rerender: rerenderLater, unmount: leaveLater } = render(panelOf(26));

            // The text is in the box without the box holding the focus (dictation, autofill), so no blur saves it before the submit does, and this is the
            // submit that finds it unsaved. A box that kept the focus would be blurred by the next frame once the submit locks it, and that blur saves it again.
            // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot set a text without focusing the box
            fireEvent.change(screen.getByRole("textbox"), { target: { value: "Typed after returning" } });
            await user.click(screen.getByRole("button", { name: "Submit review" }));
            await act(async () => {
                await Promise.resolve();
            });

            // The queued save lands: the draft now holds a verdict newer than the render the submit began in.
            draftState.verdict = "approve";
            rerenderLater(panelOf(26));
            await act(async () => {
                answerEarlier({ status: "ok" });
                await earlier;
            });
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(2);
            });

            expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Typed after returning" }));
            expect(setReview.mock.lastCall?.[0]).not.toHaveProperty("verdict");

            leaveLater();
        } finally {
            draftState.verdict = "comment";
        }
    });

    it("sends no verdict with a summary-only blur save, so a verdict stored by another panel is not undone by the one a reopened panel rendered with", async () => {
        const user = userEvent.setup();

        let answerVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const verdictSave = new Promise<{ status: string }>((resolve) => {
            answerVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await verdictSave).mockResolvedValue({ status: "ok" });

        try {
            const { unmount: leaveFirst } = render(panelOf(31));

            await user.click(screen.getByRole("radio", { name: "Approve" }));
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(1);
            });
            leaveFirst();

            // The reopened panel still renders the old verdict and queues a blur save behind the verdict save.
            const { rerender, unmount } = render(panelOf(31));

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "Summary only");
            await user.tab();

            // The verdict reaches the live query before the queued save runs.
            draftState.verdict = "approve";
            rerender(panelOf(31));
            await act(async () => {
                answerVerdict({ status: "ok" });
                await verdictSave;
            });
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(2);
            });

            expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Summary only" }));
            expect(setReview.mock.lastCall?.[0]).not.toHaveProperty("verdict");
            unmount();
        } finally {
            draftState.verdict = "comment";
        }
    });

    it("saves a verdict chosen in a reopened panel with the summary an earlier queued save stored, not the text its own render holds", async () => {
        const user = userEvent.setup();

        let answerSummary: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const summarySave = new Promise<{ status: string }>((resolve) => {
            answerSummary = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await summarySave).mockResolvedValue({ status: "ok" });

        // The reviewer saves a new summary, leaves while it is out, and comes back: the live draft still holds "Looks fine".
        const { unmount: leaveFirst } = render(panelOf(32));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "New summary");
        await user.tab();
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        leaveFirst();

        const { unmount } = render(panelOf(32));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await act(async () => {
            answerSummary({ status: "ok" });
            await summarySave;
        });
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(2);
        });

        expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "New summary", verdict: "approve" }));
        unmount();
    });

    it("does not replace a newer summary saved in another panel when a verdict is chosen in a render that holds an older one", async () => {
        const user = userEvent.setup();

        account.userId = "user";
        setReview.mockReset();
        setReview.mockResolvedValue({ status: "ok" });

        // One panel saves a newer summary, and the save finishes, so the queue is idle.
        const { unmount: leaveFirst } = render(panelOf(33));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Newer summary");
        await user.tab();
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        await act(async () => {
            await Promise.resolve();
        });
        leaveFirst();

        // Another panel still renders the older "Looks fine" and a verdict is chosen in it.
        const { unmount } = render(panelOf(33));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(2);
        });

        expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Newer summary", verdict: "approve" }));
        unmount();
    });

    it("does not bring back a summary saved here when another tab discarded the draft while the panel was closed", async () => {
        const user = userEvent.setup();

        account.userId = "user";
        setReview.mockReset();
        setReview.mockResolvedValue({ status: "ok" });

        try {
            // A summary is saved here, and the live draft catches up with it.
            const { unmount: leaveFirst } = render(panelOf(34));

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "Removed summary");
            await user.tab();
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(1);
            });
            await act(async () => {
                await Promise.resolve();
            });
            leaveFirst();

            // Another tab discards the draft while the panel is closed; the reopened panel finds none.
            draftState.gone = true;

            const { unmount } = render(panelOf(34));

            await user.click(screen.getByRole("radio", { name: "Approve" }));
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(2);
            });

            expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "", verdict: "approve" }));
            unmount();
        } finally {
            draftState.gone = false;
        }
    });

    it("keeps a summary another device restored when a verdict is chosen after a summary saved here", async () => {
        const user = userEvent.setup();

        account.userId = "user";
        setReview.mockReset();
        setReview.mockResolvedValue({ status: "ok" });

        try {
            // A summary is saved here, and the live draft catches up with it.
            const { rerender, unmount: leaveFirst } = render(panelOf(36));

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "Saved here");
            await user.tab();
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(1);
            });
            draftState.body = "Saved here";
            rerender(panelOf(36));
            await act(async () => {
                await Promise.resolve();
            });
            leaveFirst();

            // Another device restores the earlier summary, and a verdict is chosen in the reopened panel.
            draftState.body = "Looks fine";

            const { unmount } = render(panelOf(36));

            await user.click(screen.getByRole("radio", { name: "Approve" }));
            await waitFor(() => {
                expect(setReview).toHaveBeenCalledTimes(2);
            });

            expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Looks fine", verdict: "approve" }));
            unmount();
        } finally {
            draftState.body = "Looks fine";
        }
    });

    it("keeps the summary typed while a discard waits for its answer, and clears only the text the discard was confirmed with", async () => {
        const user = userEvent.setup();

        let finishDiscard: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const discarding = new Promise<{ status: string }>((resolve) => {
            finishDiscard = resolve;
        });

        account.userId = "user";
        // Pressing Discard takes the focus off the box, which saves what was typed in it: the save is answered.
        setReview.mockReset().mockResolvedValue({ status: "ok" });
        discard.mockReset();
        discard.mockImplementationOnce(async () => await discarding);

        const { unmount } = render(panelOf(34));

        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Confirmed with this");
        await user.click(screen.getByRole("button", { name: "Discard" }));
        await user.click(screen.getByRole("button", { name: "Discard the review" }));
        await waitFor(() => {
            expect(discard).toHaveBeenCalledTimes(1);
        });
        // Text typed while the deletion is still pending is a newer draft.
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Typed while it waited");

        await act(async () => {
            finishDiscard({ status: "ok" });
            await discarding;
        });

        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Typed while it waited");
        unmount();
        discard.mockReset();
        discard.mockImplementation(async () => {
            return { status: "ok" };
        });
    });

    it("sends the account that confirmed the discard with the deletion", async () => {
        const user = userEvent.setup();

        account.userId = "user";
        setReview.mockReset();
        discard.mockClear();

        const { unmount } = render(panelOf(33));

        await user.click(screen.getByRole("button", { name: "Discard" }));
        await user.click(screen.getByRole("button", { name: "Discard the review" }));
        await waitFor(() => {
            expect(discard).toHaveBeenCalledTimes(1);
        });

        expect(discard).toHaveBeenCalledWith({ commentIds: [], confirmedBy: "user", number: 33, repository: expect.any(String) });
        unmount();
    });

    it("names the comments on screen when the discard is confirmed, so a comment saved after it survives", async () => {
        const user = userEvent.setup();

        account.userId = "user";
        setReview.mockReset();
        discard.mockClear();
        draftState.comments = [{ id: "c1" }, { id: "c2" }];

        const { unmount } = render(panelOf(35));

        await user.click(screen.getByRole("button", { name: "Discard" }));
        await user.click(screen.getByRole("button", { name: "Discard the review" }));
        await waitFor(() => {
            expect(discard).toHaveBeenCalledTimes(1);
        });

        expect(discard).toHaveBeenCalledWith({ commentIds: ["c1", "c2"], confirmedBy: "user", number: 35, repository: expect.any(String) });
        draftState.comments = [];
        unmount();
    });

    it("runs a discard in the save queue, so a save asked for while it waits runs after it and is not deleted by it", async () => {
        const user = userEvent.setup();

        let finishDiscard: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const discarding = new Promise<{ status: string }>((resolve) => {
            finishDiscard = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockResolvedValue({ status: "ok" });
        discard.mockReset();
        discard.mockImplementationOnce(async () => await discarding);

        const { unmount } = render(panelOf(32));

        // No save is pending, so the discard is sent at once.
        await user.click(screen.getByRole("button", { name: "Discard" }));
        await user.click(screen.getByRole("button", { name: "Discard the review" }));
        await waitFor(() => {
            expect(discard).toHaveBeenCalledTimes(1);
        });
        // A summary is typed and saved while the discard waits.
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Written during the discard");
        await user.tab();

        // The deletion is under way: the newer save is not sent beside it.
        expect(setReview).not.toHaveBeenCalled();

        await act(async () => {
            finishDiscard({ status: "ok" });
            await discarding;
        });
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Written during the discard" }));
        expect(setReview.mock.lastCall?.[0]).not.toHaveProperty("verdict");
        unmount();
        discard.mockReset();
        discard.mockImplementation(async () => {
            return { status: "ok" };
        });
    });

    it("saves typed text without a verdict after the verdict just chosen in this panel, so the stored one stays", async () => {
        const user = userEvent.setup();

        let answerVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const verdictSave = new Promise<{ status: string }>((resolve) => {
            answerVerdict = resolve;
        });

        account.userId = "user";
        setReview.mockReset();
        setReview.mockImplementationOnce(async () => await verdictSave).mockResolvedValue({ status: "ok" });
        submit.mockClear();

        const { unmount } = render(panelOf(27));

        await user.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        // The text is in the box without the box holding the focus (dictation, autofill), so no blur saves it before the submit does, and this is the
        // submit that finds it unsaved. A box that kept the focus would be blurred by the next frame once the submit locks it, and that blur saves it again.
        // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot set a text without focusing the box
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Typed with the verdict" } });
        await user.click(screen.getByRole("button", { name: "Submit review" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The verdict save answers; the draft the panel reads still shows the older verdict.
        await act(async () => {
            answerVerdict({ status: "ok" });
            await verdictSave;
        });
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(2);
        });

        expect(setReview).toHaveBeenLastCalledWith(expect.objectContaining({ body: "Typed with the verdict" }));
        expect(setReview.mock.lastCall?.[0]).not.toHaveProperty("verdict");

        unmount();
    });

    it("posts a draft without comments that sits on an earlier commit as it is stored, on the head the reviewer confirmed, without saving it again", async () => {
        const user = userEvent.setup();

        setReview.mockReset();
        setReview.mockResolvedValue({ status: "ok" });
        submit.mockClear();
        draftState.commitId = "b".repeat(40);

        try {
            const view = render(panelOf(23));

            await user.click(screen.getByRole("button", { name: "Submit review" }));

            await waitFor(() => {
                expect(submit).toHaveBeenCalledTimes(1);
            });

            // Nothing was typed: no write could pair a stale summary or verdict with the stored draft, and the server posts it on the confirmed head.
            expect(setReview).not.toHaveBeenCalled();
            expect(submit).toHaveBeenCalledWith(expect.objectContaining({ expected: expect.objectContaining({ headSha: HEAD_SHA }) }));

            view.unmount();
        } finally {
            draftState.commitId = "a".repeat(40);
        }
    });
});
