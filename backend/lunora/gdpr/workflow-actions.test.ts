/** The workflow engine's "instance exists" answers a start whose stable id was already taken. */
import { describe, expect, it } from "vitest";

import { INSTANCE_EXISTS } from "./workflow-actions";

describe("INSTANCE_EXISTS", () => {
    it.each(["instance.already_exists", "Error: AlreadyExists", "workflow instance already exists", "ALREADY_EXISTS", "already-exist"])(
        "matches %s",
        (text) => {
            expect(INSTANCE_EXISTS.test(text)).toBe(true);
        },
    );

    it("does not match another failure", () => {
        expect(INSTANCE_EXISTS.test("instance.not_found")).toBe(false);
        expect(INSTANCE_EXISTS.test("workflow engine unavailable")).toBe(false);
    });
});
