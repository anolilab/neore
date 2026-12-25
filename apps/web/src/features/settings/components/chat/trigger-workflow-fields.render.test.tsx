/** What a trigger starts: the workflow it names is found wherever it is in the list, and its inputs follow the workflow's own. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TriggerWorkflowFields from "./trigger-workflow-fields";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

/** The newest page, and what a lookup of one workflow answers; `undefined` is still loading. */
const server = vi.hoisted(() => {
    return { looked: undefined as unknown[] | undefined, newest: undefined as unknown[] | undefined };
});

vi.mock("@tanstack/react-query", () => {
    const skipToken = Symbol("skipToken");

    return {
        skipToken,
        useQuery: (args: unknown) => {
            const workflows = args !== skipToken && (args as { projectId?: string }).projectId ? server.looked : server.newest;

            return { data: args === skipToken || !workflows ? undefined : { workflows } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { workflow: { functions: { listStartableWorkflows: { queryOptions: (args: unknown) => args } } } };
        },
    };
});

const DIGEST = { id: "wf-1", inputs: { properties: { topic: { type: "string" } }, required: ["topic"], type: "object" }, results: [], title: "Digest" };

const show = (triggerType: string, inputs: Record<string, string> = {}, projectId = "wf-1") => {
    const onChange = vi.fn();

    render(<TriggerWorkflowFields onChange={onChange} triggerType={triggerType} workflow={{ inputs, projectId }} />);

    return onChange;
};

beforeEach(() => {
    server.looked = undefined;
    server.newest = undefined;
});

afterEach(cleanup);

describe("the workflow of a trigger", () => {
    it("is not called gone before the lookup has answered", () => {
        server.newest = [];
        show("schedule");
        expect(screen.queryByText("A workflow that is gone")).toBeNull();
        cleanup();

        server.looked = [];
        show("schedule");
        expect(screen.getByText("A workflow that is gone")).toBeTruthy();
        cleanup();

        server.looked = [DIGEST];
        show("schedule");
        expect(screen.getByText("Digest")).toBeTruthy();
    });

    it("offers to remove an input the workflow no longer takes", () => {
        server.newest = [DIGEST];

        const onChange = show("schedule", { old: "x", topic: "tides" });

        fireEvent.click(screen.getByRole("button", { name: "Remove old" }));

        expect(onChange).toHaveBeenCalledWith({ inputs: { topic: "tides" }, projectId: "wf-1" });
        cleanup();

        server.newest = [{ ...DIGEST, inputs: undefined }];
        show("schedule", { topic: "tides" });
        expect(screen.getByRole("button", { name: "Remove topic" })).toBeTruthy();
    });

    it("names what the trigger brings: fields of a webhook, the text of an event", () => {
        server.newest = [DIGEST];

        show("webhook");
        expect(screen.getByText("{{payload.title}}")).toBeTruthy();
        cleanup();

        show("event");
        expect(screen.getByText("{{payload}}")).toBeTruthy();
        cleanup();

        show("schedule");
        expect(screen.queryByText("{{payload}}")).toBeNull();
    });

    it("is not offered to a person who has none", () => {
        server.newest = [];
        show("schedule", {}, "");
        expect(screen.queryByText("Starts")).toBeNull();
    });
});
