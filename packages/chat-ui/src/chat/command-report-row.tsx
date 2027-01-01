import { useLingui } from "@lingui/react/macro";
import { CaretDownIcon, CaretRightIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";

import { readCommandReport } from "../utils/command-report";

/** Compact, collapsible stand-in for the report of a command that ended on the person's computer. */
const CommandReportRow = ({ text }: { text: string }) => {
    const { t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);
    const panelId = useId();
    const { command, output } = readCommandReport(text);

    return (
        <div className="surface-flat w-full max-w-sm rounded-xl px-2.5 py-2 text-left text-xs">
            <button
                aria-controls={panelId}
                aria-expanded={isOpen}
                className="text-foreground focus-visible:ring-ring flex min-h-6 w-full items-center gap-2 rounded-md font-medium focus-visible:ring-2 focus-visible:outline-none"
                onClick={() => setIsOpen((open) => !open)}
                type="button"
            >
                <TerminalWindowIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <span className="flex-1 text-left">{t`A command on your computer ended`}</span>
                {isOpen ? <CaretDownIcon aria-hidden="true" className="size-3.5" /> : <CaretRightIcon aria-hidden="true" className="size-3.5" />}
            </button>
            <div aria-hidden={!isOpen} className={isOpen ? "block" : "hidden"} id={panelId}>
                <pre className="mt-2 font-mono whitespace-pre-wrap">{command}</pre>
                <pre className="border-border mt-2 max-h-60 overflow-y-auto border-t pt-2 font-mono whitespace-pre-wrap">{output}</pre>
            </div>
        </div>
    );
};

export default CommandReportRow;
