import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

// The view itself, not the web app's wrapper: only this project's tests have a DOM.
import McpAppView from "../../../../../../packages/chat-ui/src/chat/mcp-app-view";

const app = vi.hoisted(() => {
    return { report: undefined as ((size: { height?: number; width?: number }) => void) | undefined };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

// By path: the package is a dependency of chat-ui, not of this app.
vi.mock("../../../../../../packages/chat-ui/node_modules/@mcp-ui/client/dist/index.mjs", () => {
    return {
        AppRenderer: ({ onSizeChanged }: { onSizeChanged: typeof app.report }) => {
            app.report = onSizeChanged;

            return <iframe title="app" />;
        },
    };
});

it("collapses an app that reports no height, keeps its frame, and opens again when it has content", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ contents: [{ mimeType: "text/html;profile=mcp-app", text: "<p>app</p>", uri: "ui://x" }] }));
    render(
        <McpAppView
            framePath="/frame"
            frameSource="frame"
            lunoraSiteUrl="https://lunora.test"
            part={{ state: "output-available", toolCallId: "1", type: "tool-x" } as never}
            resourceUri="ui://x"
            serverName="srv"
            toolName="tool"
        />,
    );
    const frame = await screen.findByTitle("app");
    // eslint-disable-next-line testing-library/no-node-access -- the collapse is a layout state with nothing a query finds
    const isEmpty = () => frame.closest("[data-mcp-app-empty]") !== null;

    act(() => app.report?.({ width: 300 }));
    expect(isEmpty()).toBe(false);

    act(() => app.report?.({ height: 0 }));
    expect(isEmpty()).toBe(true);
    // The same frame, still in the page: it has to be able to report again.
    expect(screen.getByTitle("app")).toBe(frame);

    act(() => app.report?.({ height: 240 }));
    expect(isEmpty()).toBe(false);
});
