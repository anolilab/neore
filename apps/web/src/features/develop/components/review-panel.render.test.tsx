/** Submitting a review waits for the verdict and summary saves still in flight. */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ReviewPanel from "./review-panel";

const HEAD_SHA = "a".repeat(40);

const { account, setReview, submit } = vi.hoisted(() => {
    return {
        account: { userId: "user" },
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
                discard: { mutateAsync: vi.fn() },
                saveComment: { mutateAsync: vi.fn() },
                setReview: { mutateAsync: setReview },
            };
        },
        useReviewActions: () => {
            return { submit: { isPending: false, mutateAsync: submit } };
        },
        useReviewDraft: () => {
            return { data: { body: "Looks fine", comments: [], commitId: "a".repeat(40), submitting: false, verdict: "comment" } };
        },
    };
});

vi.mock("../lib/use-develop", () => {
    return { useDevelopGrant: () => 0, useDevelopUser: () => account.userId };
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
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // The tsconfig lib predates `Promise.withResolvers`.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));

        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });

        // The save has not answered: the stored verdict is still the old one, so nothing may be posted yet.
        expect(submit).not.toHaveBeenCalled();

        storeVerdict({ status: "ok" });

        await waitFor(() => {
            expect(submit).toHaveBeenCalledTimes(1);
        });

        // The post carries the comparison the reviewer confirmed, so the server can refuse it after a retarget with the same head.
        expect(submit).toHaveBeenCalledWith({ baseBranch: "main", baseSha: "base1", headSha: HEAD_SHA });
    });

    it("posts nothing when the verdict could not be stored", async () => {
        setReview.mockImplementation(async () => {
            return { status: "failed" };
        });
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

        fireEvent.click(screen.getByRole("radio", { name: "Request changes" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));

        await waitFor(() => {
            expect(setReview).toHaveBeenCalled();
        });
        await screen.findByRole("alert");

        expect(submit).not.toHaveBeenCalled();
    });

    it("holds Submit review and posts nothing while the page it was written on is not confirmed current", async () => {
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

        fireEvent.click(button);
        await Promise.resolve();

        expect(submit).not.toHaveBeenCalled();
    });

    it("posts nothing when a refresh starts while the verdict just chosen is still saving", async () => {
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));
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
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));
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
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));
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

    it("does not write a save that was queued behind another one once the panel is gone", async () => {
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        // A verdict save is in flight, and the summary typed after it queues a second save behind it (on blur).
        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        await waitFor(() => {
            expect(setReview).toHaveBeenCalledTimes(1);
        });
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Typed after the verdict" } });
        fireEvent.blur(screen.getByRole("textbox"));

        // The panel goes away, and the account may be another one by the time the queue resumes.
        unmount();

        await act(async () => {
            storeVerdict({ status: "ok" });
            await stored;
        });

        // The queued save would write the old account's summary under whichever account is signed in now.
        expect(setReview).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["the base branch", { baseBranch: "release", baseSha: "base1" }],
        ["the base commit", { baseBranch: "main", baseSha: "base2" }],
    ])("posts nothing, and asks for a look at the new version, when %s changes under the same head while the verdict is still saving", async (_name, moved) => {
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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

        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));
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
        let storeVerdict: (outcome: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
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
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Typed after the last save" } });
        fireEvent.click(screen.getByRole("radio", { name: "Approve" }));
        fireEvent.click(screen.getByRole("button", { name: "Submit review" }));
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
});
