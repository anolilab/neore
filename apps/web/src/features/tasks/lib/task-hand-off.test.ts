// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import { handOffTask, readTaskHandOff, signUpForTaskHref, takeTaskHandOff } from "./task-hand-off";

const TASK = { cronExpression: "0 1 * * *", instructions: "Read the new support tickets", timezone: "Asia/Tokyo" };

describe("task hand-off", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it("gives the task once", () => {
        handOffTask(TASK);

        expect(takeTaskHandOff()).toEqual(TASK);
        expect(takeTaskHandOff()).toBeUndefined();
    });

    it("can be read without being taken", () => {
        handOffTask({ ...TASK, model: "picked/model" });

        expect(readTaskHandOff()).toEqual({ ...TASK, model: "picked/model" });
        expect(takeTaskHandOff()).toEqual({ ...TASK, model: "picked/model" });
    });

    it.each([
        ["/auth/sign-up", "/auth/sign-up?redirectTo=%2Ftasks"],
        ["/auth/sign-up?invite=abc", "/auth/sign-up?invite=abc&redirectTo=%2Ftasks"],
    ])("goes from %s to the tasks page", (from, to) => {
        expect(signUpForTaskHref(from)).toBe(to);
    });

    it("drops a task older than an hour, and does not keep it", () => {
        handOffTask(TASK, 0);

        expect(takeTaskHandOff(60 * 60 * 1000)).toBeUndefined();
        expect(localStorage).toHaveLength(0);
    });

    it.each(["not json", "{}", '{"at":1,"cronExpression":"","instructions":""}'])("reads %s as nothing", (kept) => {
        localStorage.setItem("task-hand-off", kept);

        expect(takeTaskHandOff(2)).toBeUndefined();
    });
});
