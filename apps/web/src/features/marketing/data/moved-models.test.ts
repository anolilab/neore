import { RETIRED_MODEL_ALIASES } from "@neore/ai/models";
import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";

import { Route } from "@/routes/(public)/models/$modelSlug";

import { ALL_MODELS } from "./models-data";
import { MOVED_MODEL_PAGES } from "./moved-models";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_SITE_URL: "https://neore.test" } };
});
vi.mock("@/features/marketing/components/model-detail-page", () => {
    return { default: () => null };
});

/** What the page's loader throws for an address. */
const thrownFor = async (modelSlug: string): Promise<unknown> => {
    const loader = Route.options.loader as (options: unknown) => Promise<unknown>;

    return await loader({ context: {}, params: { modelSlug } }).then(
        () => undefined,
        (error: unknown) => error,
    );
};

const redirectOf = (thrown: unknown): { params?: { modelSlug?: string }; statusCode?: number; to?: string } | undefined =>
    isRedirect(thrown) ? (thrown.options as object) : undefined;

describe("the page of a model that left the catalog", () => {
    it("moves for good to the page of the model that runs its chats now", async () => {
        expect(redirectOf(await thrownFor("o3"))).toMatchObject({ params: { modelSlug: "gpt-5-1" }, statusCode: 308, to: "/models/$modelSlug" });
    });

    it("moves to the list of models when that model has no page", async () => {
        expect(redirectOf(await thrownFor("qwen3-4b"))).toMatchObject({ statusCode: 308, to: "/models" });
    });

    it.each(Object.entries(MOVED_MODEL_PAGES))("moves %s (%s) to a page that exists", async (slug, retiredId) => {
        const target = redirectOf(await thrownFor(slug));
        const page = target?.params?.modelSlug;

        expect(RETIRED_MODEL_ALIASES).toHaveProperty([retiredId]);
        expect(target?.statusCode).toBe(308);
        expect(page === undefined ? target?.to === "/models" : ALL_MODELS.some((model) => model.slug === page)).toBe(true);
    });

    it("stays not found for an address that never was one, an inherited property name included", async () => {
        expect(await thrownFor("constructor")).toMatchObject({ isNotFound: true });
    });

    it("is not among the models the sitemap lists", () => {
        expect(ALL_MODELS.filter(({ slug }) => Object.hasOwn(MOVED_MODEL_PAGES, slug))).toHaveLength(0);
    });
});
