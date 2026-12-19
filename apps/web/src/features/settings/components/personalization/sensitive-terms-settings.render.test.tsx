// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SensitiveTermsSettings from "./sensitive-terms-settings";

const harness = vi.hoisted(() => {
    return {
        calls: [] as unknown[],
        /** While set, saving rejects with this error. */
        failWith: undefined as Error | undefined,
        /** While set, reading the saved list fails. */
        readFails: false,
        terms: ["Anna Müller"] as string[],
    };
});

const toast = vi.hoisted(() => {
    return { error: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    sensitive_terms_store: {
                        getSensitiveTerms: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        if (harness.readFails) {
                                            throw new Error("read failed");
                                        }

                                        return { terms: [...harness.terms] };
                                    },
                                    queryKey: ["sensitive-terms"],
                                };
                            },
                        },
                        setSensitiveTerms: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: { expected?: string[]; terms: string[] }) => {
                                        harness.calls.push(args);

                                        if (harness.failWith) {
                                            throw harness.failWith;
                                        }

                                        harness.terms = [...args.terms];

                                        return null;
                                    },
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const renderSection = async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <SensitiveTermsSettings />
        </QueryClientProvider>,
    );
};

const addEntry = (word: string) => {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: word } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
};

describe("SensitiveTermsSettings", () => {
    beforeEach(() => {
        harness.calls = [];
        harness.failWith = undefined;
        harness.readFails = false;
        harness.terms = ["Anna Müller"];
        toast.error.mockClear();
    });

    it("shows the saved terms and saves the whole list once a term is added", async () => {
        await renderSection();
        await screen.findByRole("list", { name: "Your sensitive terms" });

        expect(screen.getByText("Anna Müller")).toBeTruthy();

        addEntry("Berlin Office");
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(harness.calls).toEqual([{ expected: ["Anna Müller"], terms: ["Anna Müller", "Berlin Office"] }]);
        });
    });

    it("does not add a term the list already holds, whatever its case", async () => {
        await renderSection();
        await screen.findByRole("list", { name: "Your sensitive terms" });

        addEntry("anna müller");

        expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    });

    it("removes a term and saves the list without it", async () => {
        await renderSection();
        await screen.findByRole("list", { name: "Your sensitive terms" });

        fireEvent.click(screen.getByRole("button", { name: "Remove Anna Müller" }));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(harness.calls).toEqual([{ expected: ["Anna Müller"], terms: [] }]);
        });
        expect(await screen.findByText("No sensitive terms yet.")).toBeTruthy();
    });

    it("offers no edit while the saved list cannot be read, so a save cannot replace it", async () => {
        harness.readFails = true;

        await renderSection();

        expect(await screen.findByText("Your sensitive terms could not be loaded, so they cannot be changed yet.")).toBeTruthy();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    });

    it("keeps the edit and shows the refusal when a save fails", async () => {
        harness.failWith = new Error("Too many sensitive terms");

        await renderSection();
        await screen.findByRole("list", { name: "Your sensitive terms" });

        addEntry("Berlin Office");
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledWith("Too many sensitive terms");
        });
        expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    });
});
