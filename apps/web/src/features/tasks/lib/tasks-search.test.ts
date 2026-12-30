import { taskLink } from "@neore/backend/tasks/link";
import { describe, expect, it } from "vitest";

import { validateTasksSearch } from "./tasks-search";

describe(validateTasksSearch, () => {
    it("takes the task a link names, and nothing else", () => {
        expect(validateTasksSearch({ task: "t1" })).toStrictEqual({ task: "t1" });

        for (const task of ["", 1, undefined, ["t1"]]) {
            expect(validateTasksSearch({ task })).toStrictEqual({});
        }
    });

    it("reads the address the notices of the backend link to", () => {
        const { pathname, searchParams } = new URL(taskLink("a b&c"), "https://neore.example");

        expect(pathname).toBe("/tasks");
        expect(validateTasksSearch(Object.fromEntries(searchParams))).toStrictEqual({ task: "a b&c" });
    });
});
