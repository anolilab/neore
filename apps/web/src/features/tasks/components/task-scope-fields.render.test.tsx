/** The limits of a task: a switch turns on a list that starts empty, and an entry that is gone stays picked until it is removed. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskScope } from "../lib/task-board";
import TaskScopeFields from "./task-scope-fields";

const lists = vi.hoisted(() => {
    return { collections: [{ _id: "c1", name: "Contracts" }], files: [{ _id: "f1", name: "prices.pdf" }], rules: { files: [{ id: "r1", title: "Tone" }] } };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, words: { one: string; other: string }) => (count === 1 ? words.one : words.other).replace("#", () => String(count)) };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useQuery: (options: { data: unknown }) => {
            return { data: options.data, isError: false, isPending: false };
        },
    };
});
vi.mock("@/features/settings/components/chat/bot-tool-selection", () => {
    return {
        SelectorList: ({ values }: { values: string[] }) => <output>{values.join(",")}</output>,
        useToolCatalog: () => {
            return {};
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const answer = (data: unknown) => {
        return {
            queryOptions: () => {
                return { data };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                knowledge: { collections: { listCollections: answer(lists.collections) }, functions: { listFiles: answer(lists.files) } },
                projects: { functions: { listProjectRuleFiles: answer(lists.rules) } },
            };
        },
    };
});

const seen: { scope: TaskScope } = { scope: {} };

const Harness = ({ initial }: { initial: TaskScope }) => {
    const [scope, setScope] = useState(initial);

    return (
        <TaskScopeFields
            onChange={(next) => {
                seen.scope = next;
                setScope(next);
            }}
            onPendingChange={() => {}}
            projectId={"p1" as never}
            skills={{ hasFailed: false, isLoading: false, options: [{ _id: "s1" as never, name: "Research", slug: "research" }] }}
            value={scope}
        />
    );
};

const GONE = /1 picked entry is not available here/u;

beforeEach(() => {
    seen.scope = {};
});

describe("a task's limits", () => {
    it("start empty when switched on, so nothing is allowed until it is picked, and go away when switched off", async () => {
        const user = userEvent.setup();

        render(<Harness initial={{}} />);

        await user.click(screen.getByRole("switch", { name: "Limit tools" }));
        expect(seen.scope.tools).toStrictEqual([]);

        await user.click(screen.getByRole("switch", { name: "Limit files" }));
        expect(seen.scope.files).toStrictEqual({ collectionIds: [], fileIds: [], ruleFileIds: [] });

        await user.click(screen.getByRole("checkbox", { name: "Contracts" }));
        await user.click(screen.getByRole("checkbox", { name: "Tone" }));
        expect(seen.scope.files).toStrictEqual({ collectionIds: ["c1"], fileIds: [], ruleFileIds: ["r1"] });

        await user.click(screen.getByRole("switch", { name: "Limit files" }));
        expect(seen.scope.files).toBeUndefined();

        // Switched on again, the picks are back.
        await user.click(screen.getByRole("switch", { name: "Limit files" }));
        expect(seen.scope.files).toStrictEqual({ collectionIds: ["c1"], fileIds: [], ruleFileIds: ["r1"] });
    });

    it("keep a file that is gone until the person removes it", async () => {
        const user = userEvent.setup();

        render(<Harness initial={{ files: { collectionIds: [], fileIds: ["deleted" as never, "f1" as never], ruleFileIds: [] } }} />);

        await user.click(screen.getByRole("checkbox", { name: GONE }));

        expect(seen.scope.files?.fileIds).toStrictEqual(["f1"]);
        expect(screen.getByRole("group", { name: "Knowledge files" }).matches(":focus")).toBe(true);
    });
});
