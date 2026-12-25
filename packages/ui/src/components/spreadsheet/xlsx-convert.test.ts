import { describe, expect, it } from "vitest";

import { csvToRows } from "./xlsx-convert";

describe(csvToRows, () => {
    it("has the cells the sheet shows, a quoted one after a space and semicolons in a comma sheet included", () => {
        expect(csvToRows('name,place,note\nAnna, "Berlin, Mitte", ok\n"a;b;c",d;e,f;g')).toEqual([
            ["name", "place", "note"],
            ["Anna", "Berlin, Mitte", " ok"],
            ["a;b;c", "d;e", "f;g"],
        ]);
    });
});
