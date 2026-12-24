/** The owner's policy editor: a form edit becomes the document that is saved, a bad document cannot be saved, and a refused save keeps the text. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PolicyEditor from "./policy-editor";

const save = vi.hoisted(() => {
    return { error: null as unknown, mutateAsync: vi.fn(async (_input: { document: string; expectedRevision: number }): Promise<unknown> => undefined) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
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

const open = () => {
    const onReload = vi.fn(async () => undefined);

    render(<PolicyEditor initialText={STORED} onReload={onReload} revision={4} />);

    return onReload;
};

const saveButton = (): HTMLButtonElement => screen.getByRole("button", { name: "Save" });

const showDocument = (): HTMLTextAreaElement => {
    fireEvent.click(screen.getByRole("tab", { name: "Document" }));

    return screen.getByLabelText<HTMLTextAreaElement>("Policy document (JSON)");
};

describe("the organization policy editor", () => {
    beforeEach(() => {
        save.error = null;
        save.mutateAsync.mockReset();
        save.mutateAsync.mockResolvedValue(undefined);
    });

    it("saves the document a form edit makes, at the revision it was read at, and only once something changed", async () => {
        const onReload = open();

        expect(saveButton().disabled).toBe(true);

        fireEvent.click(screen.getByRole("switch", { name: "Telemetry" }));
        fireEvent.click(saveButton());

        await waitFor(() => {
            expect(onReload).toHaveBeenCalledTimes(1);
        });

        const [input] = save.mutateAsync.mock.calls[0]!;

        expect(input.expectedRevision).toBe(4);
        expect(JSON.parse(input.document)).toStrictEqual({ permissionCap: "ask", schemaVersion: 1, telemetry: "off" });
    });

    it("takes the model list when the field is left", () => {
        open();

        const field = screen.getByLabelText("Allowed models");

        fireEvent.change(field, { target: { value: "a\n b,\n" } });
        fireEvent.blur(field);

        expect(JSON.parse(showDocument().value)).toMatchObject({ models: { allowed: ["a", "b"] } });
    });

    it("names what is wrong with a document and does not offer to save it", () => {
        open();
        fireEvent.change(showDocument(), { target: { value: '{"schemaVersion":1,"telemetri":"off"}' } });

        expect(screen.getByRole("status").textContent).toContain('unknown key "telemetri"');
        expect(saveButton().disabled).toBe(true);
    });

    it("keeps the owner's text when someone else saved first, until they load the newer policy", async () => {
        save.error = Object.assign(new Error("changed"), { code: "CONFLICT" });
        save.mutateAsync.mockRejectedValue(save.error);

        const onReload = open();

        fireEvent.click(screen.getByRole("switch", { name: "Telemetry" }));
        fireEvent.click(saveButton());

        await waitFor(() => {
            expect(save.mutateAsync).toHaveBeenCalled();
        });

        expect(onReload).not.toHaveBeenCalled();
        expect(JSON.parse(showDocument().value)).toMatchObject({ telemetry: "off" });

        fireEvent.click(screen.getByRole("button", { name: "Load the newer policy" }));

        expect(onReload).toHaveBeenCalledTimes(1);
    });
});
