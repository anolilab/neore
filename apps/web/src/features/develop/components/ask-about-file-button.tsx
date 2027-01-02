"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ChatTextIcon } from "@phosphor-icons/react";
import { createContext, use } from "react";

import { TOUCH } from "../lib/touch";
import type { FileEntry } from "../lib/use-reviewed-files";

/** A file on screen, and the commit its diff is of. */
export interface AskedFile {
    patch: string;
    path: string;
    sha: string;
}

/** Opens the choice of lines; absent where there is no chat to ask in. */
export const AskAboutFileContext = createContext<((file: AskedFile) => void) | undefined>(undefined);

/** Leads from a file of the change to a question about some of its lines. Separate from commenting: nothing of it goes to the host. */
const AskAboutFileButton = ({ file: { patch, path }, sha }: { file: Pick<FileEntry, "patch" | "path">; sha: string }) => {
    const { t } = useLingui();
    const open = use(AskAboutFileContext);

    if (open === undefined || patch === null || patch === "") {
        return null;
    }

    return (
        <Button
            aria-label={t`Ask about lines of ${path}`}
            className={`h-auto shrink-0 px-2 py-0.5 text-xs ${TOUCH}`}
            onClick={() => open({ patch, path, sha })}
            size="sm"
            type="button"
            variant="ghost"
        >
            <ChatTextIcon aria-hidden className="size-4" />
            {t`Ask`}
        </Button>
    );
};

export default AskAboutFileButton;
