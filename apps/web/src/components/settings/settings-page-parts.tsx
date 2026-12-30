"use client";

import { useLingui } from "@lingui/react/macro";
import { LockIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import TabRow, { tabRowItem } from "@/components/tab-row";
import type { SettingsTab } from "@/features/settings/lib/settings-navigation";
import { partsOfPage } from "@/features/settings/lib/settings-navigation";

/** The switch between the parts of a settings page. Each part is a tab of its own, so a link or a search result opens it. Nothing on a page without parts. */
const SettingsPageParts: FC<{
    current: SettingsTab;
    lockedTabs: ReadonlySet<SettingsTab>;
    onChange: (tab: SettingsTab) => void;
    onPreview: (tab: SettingsTab) => void;
    page: SettingsTab;
    title: string;
}> = ({ current, lockedTabs, onChange, onPreview, page, title }) => {
    const { i18n } = useLingui();
    const parts = partsOfPage(page);

    if (parts.length === 0) {
        return null;
    }

    return (
        <nav aria-label={title} className="mx-auto w-full max-w-3xl px-4 pt-4 pb-2 md:px-8 md:pb-0">
            <TabRow>
                {parts.map(({ label, tab }) => (
                    <li key={tab}>
                        <button
                            aria-current={current === tab ? "page" : undefined}
                            className={tabRowItem(current === tab)}
                            onClick={() => onChange(tab)}
                            onMouseEnter={() => onPreview(tab)}
                            type="button"
                        >
                            {i18n._(label)}
                            {lockedTabs.has(tab) && <LockIcon aria-hidden="true" className="size-3 shrink-0" />}
                        </button>
                    </li>
                ))}
            </TabRow>
        </nav>
    );
};

export default SettingsPageParts;
