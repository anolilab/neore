/**
 * The app makes a Lingui instance of its own per request, and nothing activates the global one of `@lingui/core`: a message that asks it
 * throws and takes its component down. The other tests replace the macros, so only a compiled component shows it.
 */
import type { I18n } from "@lingui/core";
import { i18n as globalI18n, setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType, ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCompiled } from "./compiled-test-kit";

type Built = Record<
    "HeldRuns" | "MemoryImportDialog" | "TaskScopeSummary" | "TaskUnavailableTools" | "Toaster" | "TurnCard",
    ComponentType<Record<string, unknown>>
> & {
    messages: Parameters<I18n["load"]>[0];
    useSplitLayoutStore: {
        getState: () => { dispatch: (action: unknown) => void; layout: { panes: { tabs: string[] }[] } };
        setState: (state: unknown) => void;
    };
};

const PROBE = `
    export { default as HeldRuns } from "@/features/develop/components/held-runs";
    export { default as TurnCard } from "@/features/develop/components/turn-card";
    export { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
    export { default as MemoryImportDialog } from "@/features/settings/components/personalization/memory-import-dialog";
    export { default as TaskScopeSummary } from "@/features/tasks/components/task-scope-summary";
    export { default as TaskUnavailableTools } from "@/features/tasks/components/task-unavailable-tools";
    export { Toaster } from "@neore/ui/components/sonner";
    import { messages as de } from "@/locales/de/messages.po";
    export const messages = { de };
`;

/** What the host and the backend answer. */
const STUBS = {
    "@neore/backend/api": `export const api = { memory: { import: {} } };`,
    "features/chat/thread/composer-prefill": `export const prefillComposer = () => {};`,
    "features/develop/components/approve-action": `export default () => null;`,
    "features/develop/components/merge-panel": `export default () => null;`,
    "features/develop/components/review-panel": `export default () => null;`,
    "features/develop/components/work-on-pull-request": `export default () => null;`,
    "features/develop/lib/findings-context": `
        export const useFoundFindings = () => ({
            open: { count: 0, mustFix: 0, state: "known" },
            reading: null,
            sources: { discussions: "off", store: "off", threads: "ready" },
        });
    `,
    "features/develop/lib/use-guide": `export const useGuide = () => ({ data: null });`,
    "features/develop/lib/use-start-work": `export const useStartWork = () => ({ error: null, isPending: false, run: async () => {} });`,
    "features/develop/lib/use-conversation": `
        export const useDiscussions = () => ({ data: undefined, isError: false, isPending: false });
        export const useHeldRuns = () => ({ approve: { isPending: false }, runs: { data: { runs: [{ id: 1, name: "CI" }, { id: 2, name: "Lint" }], status: "ok" } } });
    `,
    "features/develop/lib/use-develop": `
        const rollup = { complete: true, failing: 2, optionalFailing: 1, pending: 0, state: "failing", waiting: [] };
        export const useBranchComparison = () => ({ data: { behindBy: 0, status: "ok" }, isError: false, isPending: false });
        export const usePullRequestStatus = () => ({ refetch: async () => ({ data: undefined }) });
        export const usePullRequestChecks = () => ({ data: { checks: [{ required: true }], rollup, status: "ok" }, isError: false, isPending: false });
    `,
    "features/develop/lib/use-merge": `export const useMergeStatus = () => ({ data: { state: "clean", status: "ok" }, isError: false, isPending: false });`,
    "features/develop/lib/use-refresh-readiness": `export const useRefreshReadiness = () => ({ isRefreshing: false, refresh: () => {} });`,
    "features/develop/lib/use-review": `
        const standing = { approvals: 2, changesRequested: 1, complete: true, earlierApprovals: 0, status: "ok", undatedApprovals: 0 };
        export const useReviewStanding = () => ({ data: standing, isError: false, isPending: false });
        export const useReviewDraft = () => ({ data: null });
    `,
    "lib/lunora/crpc": `
        const facts = [{ memory: "The user likes tea", type: "preference" }, { memory: "The user is a nurse", type: "identity" }];
        export const useLunoraActionOptions = () => ({
            mutationFn: async (input) => (input.facts ? { added: 2, alreadyKnown: 0, updated: 0 } : { cut: 1, dropped: 2, facts }),
        });
    `,
};

const built = {} as { module: Built; remove: () => Promise<void> };

// A real build of five components and a catalog: seconds on an idle machine, more than the default limit on a busy one.
beforeAll(async () => {
    Object.assign(built, await buildCompiled<Built>("compiled-own-instance", PROBE, STUBS));
}, 60_000);

afterAll(async () => {
    await built.remove();
});

const show = (children: ReactNode) =>
    render(
        <I18nProvider i18n={setupI18n({ locale: "de", messages: built.module.messages as never })}>
            <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        </I18nProvider>,
    );

describe("a text with a count, compiled, with an instance of the app's own", () => {
    beforeEach(() => {
        // The dialog's scroll area waits on this one, which jsdom lacks.
        Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
        // These tests prove nothing once something activates the global instance.
        expect(globalI18n.locale).toBe("");
    });

    it("shows what a task's runs may use", () => {
        const { TaskScopeSummary, TaskUnavailableTools } = built.module;
        const { container } = show(
            <>
                <TaskScopeSummary scope={{ files: { collectionIds: [], fileIds: ["a", "b"], ruleFileIds: [] }, skillIds: ["s"], tools: [] }} />
                <TaskUnavailableTools more={3} names={["send_mail"]} />
            </>,
        );

        for (const words of ["keine Werkzeuge", "2 Dateien oder Sammlungen", "1 Skill für Sub-Agenten", ". 3 weitere Tools sind nicht aufgeführt."]) {
            expect(container.textContent).toContain(words);
        }
    });

    it("shows what holds a pull request", () => {
        const { HeldRuns, TurnCard } = built.module;
        const native = { degradation: "none", supported: true };
        const capabilities = {
            groups: { checks: { requiredState: native }, merge: { now: native }, pullRequest: { checks: native }, review: { read: native } },
        };

        show(
            <TurnCard
                address={{ number: 7, repository: "octo/hello" }}
                authorLogin="octo"
                baseBranch="main"
                baseSha="base1"
                capabilities={capabilities}
                draft={false}
                headBranch="feat/cache"
                headSha={"a".repeat(40)}
                hostLabel="Host"
                mergeState="clean"
                onOpenTab={() => undefined}
                pullUrl="https://host.example/octo/hello/pull/7"
                requestNoun="pull request"
                stale={false}
                state="open"
                summary={[null, () => undefined]}
                unconfirmed={false}
            />,
        );
        expect(screen.getByText("2 erforderliche Checks schlagen fehl · 1 optionaler Check ist fehlgeschlagen.")).toBeTruthy();
        expect(screen.getByText("1 Reviewer fordert Änderungen an. 2 Genehmigungen.")).toBeTruthy();

        show(<HeldRuns address={{ number: 7, repository: "octo/hello" }} headSha={"a".repeat(40)} />);
        expect(screen.getByRole("heading", { name: "2 Läufe warten auf Freigabe" })).toBeTruthy();
    });

    it("imports memories, from the paste to the notice", async () => {
        const user = userEvent.setup();
        const { MemoryImportDialog, Toaster } = built.module;

        show(
            <>
                <MemoryImportDialog memoryEnabled onEnableMemory={vi.fn()} onImported={vi.fn()} />
                <Toaster />
            </>,
        );
        await user.click(screen.getByRole("button"));
        await user.type(await screen.findByRole("textbox"), "x");
        await user.click(screen.getByRole("button", { name: "Vorschau" }));

        const save = await screen.findByRole("button", { name: "2 Erinnerungen speichern" });

        expect(screen.getByText("2 Zeilen wurden ausgelassen, weil sie nicht dich betreffen oder sensibel sind.")).toBeTruthy();
        expect(screen.getByText("1 weitere Zeile lag über dem Limit.")).toBeTruthy();

        await user.click(save);
        expect(await screen.findByText("2 neue Erinnerungen gespeichert")).toBeTruthy();
    });

    it("opens a chat in a full tab strip and says which busy tab it closed", async () => {
        const { Toaster, useSplitLayoutStore } = built.module;
        const tabs = Array.from({ length: 12 }, (_, index) => `t${index}`);

        show(<Toaster />);
        useSplitLayoutStore.setState({ busyThreads: {}, isBusyKnown: false, layout: { focus: 0, panes: [{ active: 11, tabs }], sizes: {} } });
        act(() => useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" }));

        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toContain("new");
        expect(await screen.findByText("Der Tab „Chat“ wurde geschlossen, um Platz zu schaffen.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Wieder öffnen" })).toBeTruthy();
    });
});
