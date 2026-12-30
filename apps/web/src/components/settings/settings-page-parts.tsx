"use client";

import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { LockIcon } from "@phosphor-icons/react";
import type { FC } from "react";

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
            <ul className="surface-well flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-[11px] p-[3px]">
                {parts.map(({ label, tab }) => (
                    <li key={tab}>
                        <button
                            aria-current={current === tab ? "page" : undefined}
                            className={cn(
                                "focus-visible:ring-ring flex h-7 items-center gap-1.5 rounded-lg px-3 text-sm whitespace-nowrap outline-none focus-visible:ring-2 pointer-coarse:h-11",
                                current === tab
                                    ? "bg-surface-row-active surface-hairline text-foreground font-medium"
                                    : "text-muted-foreground hover:text-foreground",
                            )}
                            onClick={() => onChange(tab)}
                            onMouseEnter={() => onPreview(tab)}
                            type="button"
                        >
                            {i18n._(label)}
                            {lockedTabs.has(tab) && <LockIcon aria-hidden="true" className="size-3 shrink-0" />}
                        </button>
                    </li>
                ))}
            </ul>
        </nav>
    );
};

export default SettingsPageParts;
