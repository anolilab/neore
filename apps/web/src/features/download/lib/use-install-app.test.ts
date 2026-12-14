import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useInstallApp } from "./use-install-app";

const APP = "/manifest.json";
const PAGE = "/page-manifest/page-1";

const store = vi.hoisted(() => {
    return { installed: new Set<string>(), installApp: vi.fn(async () => undefined), prompts: new Map<string, object>() };
});

vi.mock("./install-prompt-store", () => {
    return {
        APP_MANIFEST_HREF: "/manifest.json",
        getInstallPromptFor: (href: string) => store.prompts.get(href) ?? null,
        getServerInstallPrompt: () => null,
        hasInstalledHref: (href: string) => store.installed.has(href),
        installApp: store.installApp,
        subscribeInstallPrompt: () => () => {},
    };
});

const runStandalone = (matches: boolean): void => {
    vi.stubGlobal("matchMedia", () => {
        return { addEventListener: vi.fn(), matches, removeEventListener: vi.fn() };
    });
};

describe("useInstallApp", () => {
    beforeEach(() => {
        runStandalone(false);
    });

    afterEach(() => {
        store.installed.clear();
        store.prompts.clear();
        store.installApp.mockClear();
        vi.unstubAllGlobals();
    });

    it("offers the install when the browser holds a prompt for this manifest, and starts it for that manifest", async () => {
        store.prompts.set(PAGE, {});
        const { result } = renderHook(() => useInstallApp(PAGE));

        expect(result.current).toMatchObject({ canInstall: true, installed: false });
        await result.current.install();
        expect(store.installApp).toHaveBeenCalledWith(PAGE);
    });

    it("offers nothing for a manifest the browser holds no prompt for", () => {
        store.prompts.set(APP, {});
        const { result } = renderHook(() => useInstallApp(PAGE));

        expect(result.current.canInstall).toBe(false);
    });

    it("reports an install made here and stops offering it", () => {
        store.prompts.set(PAGE, {});
        store.installed.add(PAGE);
        const { result } = renderHook(() => useInstallApp(PAGE));

        expect(result.current).toMatchObject({ canInstall: false, installed: true });
    });

    it("counts a standalone window as installed for the Neore app only, never for a page", () => {
        runStandalone(true);
        store.prompts.set(APP, {});
        store.prompts.set(PAGE, {});

        expect(renderHook(() => useInstallApp(APP)).result.current).toMatchObject({ canInstall: false, installed: true });
        expect(renderHook(() => useInstallApp(PAGE)).result.current).toMatchObject({ canInstall: true, installed: false });
    });

    it("reads iOS Safari's navigator.standalone as running installed", () => {
        vi.stubGlobal("navigator", { ...navigator, standalone: true });
        store.prompts.set(APP, {});

        expect(renderHook(() => useInstallApp(APP)).result.current.installed).toBe(true);
    });
});
