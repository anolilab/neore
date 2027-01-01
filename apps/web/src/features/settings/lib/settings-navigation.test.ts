import { describe, expect, it } from "vitest";

import { pageOfTab, partsOfPage, resolveSettingsNavigation, SETTINGS_TABS } from "./settings-navigation";

const everyTab = { activeOrganization: true, apiKey: true, diagnostics: true, organization: true };

describe("settings pages with parts", () => {
    it("lists the Models page once in the menu, with its three parts on the page", () => {
        const items = resolveSettingsNavigation(everyTab, (descriptor) => descriptor.message ?? descriptor.id).flatMap((group) => group.items);
        const menuTabs = items.filter((item) => item.page === item.tab).map((item) => item.tab);

        expect(menuTabs).toContain("chat-models");
        expect(menuTabs).not.toContain("chat-default-models");
        expect(menuTabs).not.toContain("chat-model-filters");
        expect(partsOfPage("chat-models").map((part) => part.tab)).toEqual(["chat-models", "chat-default-models", "chat-model-filters"]);
    });

    it("keeps every tab reachable: a tab the menu leaves out is a part of a page the menu lists", () => {
        for (const tab of SETTINGS_TABS) {
            const page = pageOfTab(tab);

            expect(pageOfTab(page), `${tab} is on ${page}, which is a part itself`).toBe(page);

            if (page !== tab) {
                expect(partsOfPage(page).map((part) => part.tab)).toEqual(expect.arrayContaining([page, tab]));
            }
        }
    });

    it("has no parts for an ordinary page", () => {
        expect(pageOfTab("chat-agent")).toBe("chat-agent");
        expect(partsOfPage("chat-agent")).toEqual([]);
    });
});
