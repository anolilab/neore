import { describe, expect, it } from "vitest";

import { isSecretPath, secretRows } from "./move-secret";

describe("the credential-name stand-in of the move tests", () => {
    it.each(secretRows)("$path", (row) => {
        expect(isSecretPath(row.path)).toBe(row.secret);
    });
});
