/** The owner's policy editor: a form edit becomes the document that is saved, a bad document cannot be saved, and a refused save keeps the text. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StoredPolicy } from "./policy-editor";
import PolicyEditor from "./policy-editor";

const save = vi.hoisted(() => {
    return {
        error: null as unknown,
        mutateAsync: vi.fn(async ({ expectedRevision }: { document: string; expectedRevision: number }) => {
            return { revision: expectedRevision + 1 };
        }),
        reset: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const toastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => {
    return { toast: { error: toastError, success: vi.fn() } };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { ...save, isPending: false };
        },
        useQueryClient: () => {
            return { invalidateQueries: vi.fn(async () => undefined) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    organization_policy: {
                        getTelemetryPolicy: { queryKey: () => ["telemetry"] },
                        setOrganizationPolicy: { mutationOptions: () => undefined },
                    },
                },
            };
        },
    };
});

const STORED = JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }, null, 2);

const NEWER = { document: JSON.stringify({ schemaVersion: 1, telemetry: "off" }, null, 2), revision: 5 };

const AS_STORED: StoredPolicy = { document: STORED, revision: 4 };

const open = (stored = AS_STORED) => {
    const onReload = vi.fn(async () => undefined);
    const view = render(<PolicyEditor onReload={onReload} stored={stored} />);

    return {
        onReload,
        /** The stored policy as a later read brings it. */
        readAgain: (next: StoredPolicy) => {
            view.rerender(<PolicyEditor onReload={onReload} stored={next} />);
        },
    };
};

const saveButton = (): HTMLButtonElement => screen.getByRole("button", { name: "Save" });

const showDocument = (): HTMLTextAreaElement => {
    fireEvent.click(screen.getByRole("tab", { name: "Document" }));

    return screen.getByLabelText<HTMLTextAreaElement>("Policy document (JSON)");
};

describe("the organization policy editor", () => {
    beforeEach(() => {
        save.error = null;
        save.mutateAsync.mockClear();
    });

    it("saves the document a form edit makes, at the revision it was read at, and only once something changed", async () => {
        const { onReload, readAgain } = open();

        expect(saveButton().disabled).toBe(true);

        fireEvent.click(screen.getByRole("switch", { name: "Telemetry" }));
        fireEvent.click(saveButton());

        await waitFor(() => {
            expect(onReload).toHaveBeenCalledTimes(1);
        });

        const [input] = save.mutateAsync.mock.calls[0]!;

        expect(input.expectedRevision).toBe(4);
        expect(JSON.parse(input.document)).toStrictEqual({ permissionCap: "ask", schemaVersion: 1, telemetry: "off" });

        // The policy as it was before the save, read again meanwhile, does not undo it.
        readAgain({ document: STORED, revision: 4 });

        expect(screen.getByRole<HTMLElement>("switch", { name: "Telemetry" }).getAttribute("aria-checked")).toBe("false");
        expect(saveButton().disabled).toBe(true);
    });

    it("takes the model list as it is typed, keeps the half-written text, and can be saved at once", () => {
        open();

        const field = screen.getByLabelText<HTMLTextAreaElement>("Allowed models");

        fireEvent.change(field, { target: { value: "a\n b,\n" } });

        expect(field.value).toBe("a\n b,\n");
        expect(saveButton().disabled).toBe(false);
        expect(JSON.parse(showDocument().value)).toMatchObject({ models: { allowed: ["a", "b"] } });
    });

    it("names what is wrong with a document and does not offer to save it", () => {
        open();
        fireEvent.change(showDocument(), { target: { value: '{"schemaVersion":1,"telemetri":"off"}' } });

        expect(screen.getByRole("status").textContent).toContain('unknown key "telemetri"');
        expect(saveButton().disabled).toBe(true);
    });

    it("keeps the owner's text when a newer policy is read, until they load it", () => {
        const { readAgain } = open();

        fireEvent.change(screen.getByLabelText("Allowed models"), { target: { value: "mine" } });
        readAgain(NEWER);

        expect(saveButton().disabled).toBe(true);
        expect(screen.getByRole("alert").textContent).toContain("Someone saved a newer policy");
        expect(JSON.parse(showDocument().value)).toMatchObject({ models: { allowed: ["mine"] } });

        fireEvent.click(screen.getByRole("button", { name: "Load the newer policy" }));

        expect(screen.getByLabelText<HTMLTextAreaElement>("Policy document (JSON)").value).toBe(NEWER.document);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("takes a newer policy by itself while nothing was typed", () => {
        const { readAgain } = open();

        readAgain(NEWER);

        expect(showDocument().value).toBe(NEWER.document);
    });

    it("keeps the owner's text when the server refuses the save as outdated", async () => {
        save.error = Object.assign(new Error("changed"), { code: "CONFLICT" });
        save.mutateAsync.mockRejectedValueOnce(save.error);

        const { onReload } = open();

        fireEvent.click(screen.getByRole("switch", { name: "Telemetry" }));

        expect(screen.getByRole("alert").textContent).toContain("Someone saved a newer policy");
        expect(JSON.parse(showDocument().value)).toMatchObject({ telemetry: "off" });

        fireEvent.click(screen.getByRole("button", { name: "Load the newer policy" }));

        await waitFor(() => {
            expect(onReload).toHaveBeenCalledTimes(1);
        });
    });

    it("opens a policy that cannot be read with its text, to be corrected and saved", () => {
        open({ document: '{"schemaVersion":9}', revision: 2, unreadable: true });

        expect(screen.getByRole("alert").textContent).toContain("cannot be read");
        expect(saveButton().disabled).toBe(true);

        fireEvent.change(showDocument(), { target: { value: '{"schemaVersion":1}' } });

        expect(saveButton().disabled).toBe(false);
    });

    it("does not read a file too large to be a policy", async () => {
        open();
        showDocument();

        const file = new File(["{}"], "huge.json");
        const text = vi.spyOn(file, "text");

        Object.defineProperty(file, "size", { value: 5_000_000 });
        fireEvent.change(screen.getByLabelText("Policy file"), { target: { files: [file] } });

        await waitFor(() => {
            expect(toastError).toHaveBeenCalledTimes(1);
        });

        expect(text).not.toHaveBeenCalled();
    });
});
