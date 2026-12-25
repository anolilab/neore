/** Connecting a Git server: what is sent, where a refusal is shown, and that nothing is removed without a confirmation. */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import GitServers from "./git-servers";

const { connect, list, remove } = vi.hoisted(() => {
    return { connect: vi.fn(), list: { data: undefined as unknown }, remove: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("./hooks/use-git-servers", () => {
    return {
        useGitServers: () => {
            return { connect: { isPending: false, mutateAsync: connect }, list, remove };
        },
    };
});

vi.mock("./request-noun-setting", () => {
    return { default: () => null };
});

const SERVER = { basePath: "/git", expiresAt: null, id: "c1", kind: "gitlab", login: "ada", origin: "https://git.example.com", updatedAt: 1 };

beforeEach(() => {
    connect.mockReset();
    remove.mockReset().mockResolvedValue(undefined);
    list.data = { connections: [], limit: 10 };
});

const openDialog = async () => {
    render(<GitServers />);
    fireEvent.click(screen.getByRole("button", { name: "Connect a Git server" }));

    await screen.findByRole("dialog");
};

describe("GitServers", () => {
    it("sends the address and the token, and shows a refusal at the field it is about", async () => {
        connect.mockResolvedValue({ missingScopes: ["api"], status: "missing_scope" });

        await openDialog();

        fireEvent.change(screen.getByLabelText("Address"), { target: { value: "git.example.com" } });
        fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "secret" } });
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));

        const problem = await screen.findByText("The token lacks these permissions: api.");

        expect(connect).toHaveBeenCalledWith({ address: "git.example.com", kind: "gitlab", token: "secret" });
        expect(screen.getByLabelText("Access token").getAttribute("aria-describedby")).toContain(problem.id);
        expect(screen.getByLabelText("Access token").getAttribute("aria-invalid")).toBe("true");
        expect(screen.getByLabelText("Address").getAttribute("aria-invalid")).toBe("false");
    });

    it("keeps the address of a server whose token is replaced: a token is only ever saved for one address", async () => {
        list.data = { connections: [SERVER], limit: 10 };
        render(<GitServers />);
        fireEvent.click(screen.getByRole("button", { name: "Replace token: git.example.com/git" }));

        const address = within(await screen.findByRole("dialog")).getByLabelText<HTMLInputElement>("Address");

        expect(address.value).toBe("git.example.com/git");
        expect(address.disabled).toBe(true);
    });

    it("removes a server only after the person confirmed", async () => {
        list.data = { connections: [SERVER], limit: 10 };
        render(<GitServers />);
        fireEvent.click(screen.getByRole("button", { name: "Remove: git.example.com/git" }));

        const dialog = await screen.findByRole("alertdialog");

        expect(remove).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
        await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("c1"));
    });
});
