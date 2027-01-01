"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { findFiles } from "@neore/client-runtime";
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxStatus } from "@neore/ui/components/combobox";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useState } from "react";

/** The most files listed: past them another part of the path finds the file sooner. */
const MAX_LISTED = 50;

/** Goes to a file of the change by a part of its path. */
const FindFile = ({
    files,
    isHidden,
    onFind,
}: {
    files: ReadonlyArray<{ path: string }>;
    /** Whether a file is left out of the list below. */
    isHidden: (path: string) => boolean;
    onFind: (path: string) => void;
}) => {
    const { t } = useLingui();
    const [typed, setTyped] = useState("");
    const found = findFiles(files, typed).map(({ path }) => path);
    const more = found.length - MAX_LISTED;

    return (
        <div className="w-full sm:w-72">
            <Combobox
                autoHighlight
                filter={null}
                inputValue={typed}
                items={found.slice(0, MAX_LISTED)}
                onInputValueChange={(next: string) => setTyped(next)}
                onValueChange={(path: string | null) => {
                    setTyped("");

                    if (path !== null) {
                        onFind(path);
                    }
                }}
                value={null}
            >
                <ComboboxInput
                    aria-label={t`Find a file`}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder={t`Find a file`}
                    showTrigger={false}
                    spellCheck={false}
                    startAddon={<MagnifyingGlassIcon />}
                />
                <ComboboxPopup aria-label={t`Find a file`} className="ph-no-capture">
                    <ComboboxEmpty>{t`No file of this change has that in its path.`}</ComboboxEmpty>
                    <ComboboxList aria-label={t`Files`}>
                        {(path: string) => (
                            <ComboboxItem key={path} value={path}>
                                <span className="font-mono text-xs break-all">{path}</span>
                                {isHidden(path) && <span className="text-muted-foreground text-xs"> {t`Viewed, and hidden below`}</span>}
                            </ComboboxItem>
                        )}
                    </ComboboxList>
                    <ComboboxStatus>
                        {more > 0 && <Plural one="# more file. Type more of its path." other="# more files. Type more of the path." value={more} />}
                    </ComboboxStatus>
                </ComboboxPopup>
            </Combobox>
        </div>
    );
};

export default FindFile;
