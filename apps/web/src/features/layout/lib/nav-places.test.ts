import { describe, expect, it } from "vitest";

import { isOnPage, NAV_PLACES, visiblePlaces } from "./nav-places";

const addresses = (options: Parameters<typeof visiblePlaces>[0]) => visiblePlaces(options).map((place) => place.pages.map((page) => page.to));

describe("the app's places", () => {
    it("has five, for someone signed in", () => {
        expect(addresses({ isAnonymous: false, isFlagEnabled: () => false })).toEqual([
            ["/dashboard"],
            ["/chat"],
            ["/tasks"],
            ["/prompts", "/skills", "/pages", "/vault"],
            ["/develop", "/evals"],
        ]);
    });

    it("adds Workflows to Develop where its flag is on", () => {
        expect(addresses({ isAnonymous: false, isFlagEnabled: (flag) => flag === "workflow" }).at(-1)).toEqual(["/develop", "/evals", "/workflow"]);
    });

    it("leaves a guest the pages that work without an account, and no empty place", () => {
        expect(addresses({ isAnonymous: true, isFlagEnabled: () => false })).toEqual([["/chat"], ["/prompts", "/skills"]]);
    });

    it("has every address, and what is under it, in one place only", () => {
        const pages = NAV_PLACES.flatMap((place) => place.pages);

        for (const page of pages) {
            expect(NAV_PLACES.filter((place) => place.pages.some((candidate) => isOnPage(candidate, `${page.to}/below`)))).toHaveLength(1);
        }
    });

    it("counts what is under a page as that page, not what only starts alike", () => {
        expect(isOnPage({ to: "/pages" }, "/pages/abc")).toBe(true);
        expect(isOnPage({ to: "/pages" }, "/pages-archive")).toBe(false);
    });
});
