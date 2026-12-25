import { ORGANIZATION_ACCESS_REFUSED as BACKEND_CODE } from "@neore/backend/organization-security/rules";
import { ORGANIZATION_ACCESS_REFUSED } from "@neore/client-runtime";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useAccessRefused, withAccessRefusedMark } from "./access-refused";

describe("the mark of a refused sign-in", () => {
    it("shares its code with the backend", () => {
        expect(ORGANIZATION_ACCESS_REFUSED).toBe(BACKEND_CODE);
    });

    it("is raised by the first refusal of any backend call, and not by another failure", async () => {
        const { result } = renderHook(() => useAccessRefused());
        const answers = [
            Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }),
            Response.json({ error: { code: ORGANIZATION_ACCESS_REFUSED } }, { status: 403 }),
        ];
        const call = withAccessRefusedMark(async () => answers.shift()!);

        await act(async () => {
            await call("https://api.test");
        });
        expect(result.current).toBe(false);

        await act(async () => {
            await call("https://api.test");
        });
        expect(result.current).toBe(true);
    });
});
