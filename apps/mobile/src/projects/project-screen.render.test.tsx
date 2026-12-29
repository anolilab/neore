// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillChoiceText } from "@/projects/tool-choice/skill-choice";
import { toolChoiceText } from "@/projects/tool-choice/text";

import ProjectScreen from "../../app/projects/[projectId]";

const stable = vi.hoisted(() => {
    return {
        confirm: { gone: false, refusal: undefined },
        control: { disabled: false, reason: undefined },
        offline: { isOffline: false },
        project: { error: undefined, rows: [{ defaultModel: "model", id: "project-1", title: "Docs" }] },
        threads: { error: undefined, rows: [] },
    };
});

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the screen imports the primitives itself
vi.mock(
    import("react-native"),
    () =>
        ({
            AccessibilityInfo: { announceForAccessibility: vi.fn() },
            FlatList: ({ ListEmptyComponent, ListHeaderComponent }: { ListEmptyComponent?: ReactNode; ListHeaderComponent?: ReactNode }) => (
                <div>
                    {ListHeaderComponent}
                    {ListEmptyComponent}
                </div>
            ),
            Pressable: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator; the link is rendered as an anchor here
vi.mock(
    import("expo-router"),
    () =>
        ({
            Link: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
            Stack: { Screen: () => null },
            useLocalSearchParams: () => {
                return { projectId: "project-1" };
            },
            useRouter: () => {
                return { push: vi.fn() };
            },
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the screen imports the client itself
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return {};
            },
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the screen reads the connection state itself
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.control }) as never);

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the screen reads its live rows itself
vi.mock(import("@/projects/use-projects"), () => ({ useProject: () => stable.project, useProjectConfirm: () => stable.confirm, useProjectThreads: () => stable.threads }) as never);

const mounted: Root[] = [];

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    document.body.replaceChildren();
});

describe("a project's screen", () => {
    it("links to the project's servers and apps, and to its skills, where the person chooses what its chats use", () => {
        const node = document.createElement("div");
        const root = createRoot(node);

        document.body.append(node);
        mounted.push(root);
        act(() => {
            root.render(createElement(ProjectScreen));
        });

        const link = [...node.querySelectorAll("a")].find((anchor) => anchor.textContent === toolChoiceText().entry);

        expect(link?.getAttribute("href")).toBe("/projects/tools/project-1");

        const skills = [...node.querySelectorAll("a")].find((anchor) => anchor.textContent === skillChoiceText().entry);

        expect(skills?.getAttribute("href")).toBe("/projects/skills/project-1");
    });
});
