// @vitest-environment jsdom

/** A saved server whose address carries a login is never connected, so its row says why without a connection test. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MCPServerList } from "./server-list";

const NOTE = "Not connected: put the login in a header, not in the address";
// Assembled here: an address with a login in it.
const WITH_LOGIN = ["https://name", ":", "value", "@docs.example/mcp"].join("");

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("../coding-agent-switch", () => {
    return { CodingAgentSwitch: () => null };
});

vi.mock("../trust-server-switch", () => {
    return { TrustServerSwitch: () => null };
});

const show = (url: string) => {
    render(
        <MCPServerList
            editingIndex={null}
            onDelete={vi.fn()}
            onEdit={vi.fn()}
            onEditOwnClient={vi.fn()}
            onRemoveOwnClient={vi.fn()}
            onSignIn={vi.fn()}
            onSignOut={vi.fn()}
            onTest={vi.fn()}
            onToggle={vi.fn()}
            ownClients={new Map()}
            servers={[{ enabled: true, name: "Docs", protocol: "http", url }]}
            signIns={new Map()}
            statuses={{}}
        />,
    );
};

describe(MCPServerList, () => {
    it("says why a server whose address carries a login is not connected", () => {
        show(WITH_LOGIN);

        expect(screen.getByText(NOTE)).toBeDefined();
    });

    it("says nothing of the kind for an ordinary address", () => {
        show("https://docs.example/mcp");

        expect(screen.queryByText(NOTE)).toBeNull();
    });
});
