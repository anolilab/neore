import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);

// eslint-disable-next-line no-restricted-syntax -- the start is a side effect, recorded by the order it is reached in
vi.mock(import("./start-launch-reads"), () => {
    loaded.push("launch reads");

    return {} as never;
});

// eslint-disable-next-line no-restricted-syntax -- the task registers a native background task
vi.mock(import("../notifications/background-task"), () => {
    loaded.push("background task");

    return {} as never;
});

// eslint-disable-next-line no-restricted-syntax -- the router's entry loads every screen
vi.mock("expo-router/entry", () => {
    loaded.push("router entry and every screen");

    return {} as never;
});

it("starts the launch reads before the router's entry loads the screens", async () => {
    await import("../../index");

    expect(loaded[0]).toBe("launch reads");
    expect(loaded.indexOf("launch reads")).toBeLessThan(loaded.indexOf("router entry and every screen"));
});
