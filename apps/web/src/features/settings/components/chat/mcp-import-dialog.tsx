"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useMcpImportEnabled } from "@/features/settings/hooks/use-mcp-import-enabled";
import { useCRPC } from "@/lib/lunora/crpc";
import type { NativeImportedMcpServer } from "@/lib/native/bridge";
import { importMcpServersFromComputer, openNativeDeviceSettings } from "@/lib/native/device-bridge";
import { useSupportsMcpImport } from "@/lib/native/use-native-capability";

import type { Refusal } from "./mcp/import-refusal";
import { refusalOf } from "./mcp/import-refusal";
import type { ImportCode, ImportOutcome, ImportResult, ReviewedRow, RowVerdict } from "./mcp/import-rows";
import { MAX_IMPORT_PER_REQUEST, pairOutcomes, reviewRows, rowsToSend, toRequestBody } from "./mcp/import-rows";

type Scope = "project" | "user";

/** The tool ids the computer knows (`packages/device-core/src/mcp_import/mod.rs`), with the names people know them by. */
const TOOLS = [
    { id: "claude", label: "Claude Code" },
    { id: "cursor", label: "Cursor" },
    { id: "gemini", label: "Gemini CLI" },
    { id: "windsurf", label: "Windsurf" },
    { id: "vscode", label: "VS Code" },
] as const;

type ToolId = (typeof TOOLS)[number]["id"];

/** VS Code keeps its servers in a project file only. */
const PROJECT_ONLY: ReadonlySet<ToolId> = new Set<ToolId>(["vscode"]);

type Answer = { kind: "refused"; reason: Refusal } | { kind: "sent"; servers: NativeImportedMcpServer[] };

/** Asks the computer, which asks the person there. Never rejects: the reason a question went unanswered is a value. */
const askComputer = async (scope: Scope, tools: ReadonlyArray<ToolId>): Promise<Answer> => {
    try {
        return { kind: "sent", servers: await importMcpServersFromComputer({ scope, tools }) };
    } catch (error) {
        return { kind: "refused", reason: refusalOf(error) };
    }
};

interface McpImportDialogProps {
    /** The servers saved already, to tell which of the rows are known. */
    servers: ReadonlyArray<{ name: string; url: string }>;
}

type Step = "done" | "pick" | "review";

/**
 * The import of MCP servers from other agents: the person picks which agents' settings to look at, and this computer, in its own window, asks
 * which servers to send. What arrives here is only a name, a protocol and an address per ticked server, and each is saved as a
 * switched-off draft. Shown only in the desktop app with the import switched on in its local window, and behind a flag.
 */
const McpImportDialog: FC<McpImportDialogProps> = ({ servers }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const enabled = useMcpImportEnabled();
    const supported = useSupportsMcpImport();
    const [open, setOpen] = useState(false);
    const [step, setStep] = useState<Step>("pick");
    const [scope, setScope] = useState<Scope>("user");
    const [tools, setTools] = useState<ReadonlySet<ToolId>>(new Set());
    const [isAsking, setIsAsking] = useState(false);
    const [refusal, setRefusal] = useState<Refusal | undefined>(undefined);
    const [rows, setRows] = useState<ReviewedRow[]>([]);
    const [outcomes, setOutcomes] = useState<ImportOutcome[]>([]);
    const [status, setStatus] = useState("");
    const scopeLabelId = useId();
    const toolsLabelId = useId();
    const headingRef = useRef<HTMLParagraphElement>(null);
    const focusHeading = useRef(false);
    // Bumped on every close and every question: an answer that comes later (the person may take minutes on the computer) is dropped.
    const generation = useRef(0);

    useEffect(() => {
        if (!focusHeading.current) {
            return;
        }

        focusHeading.current = false;
        headingRef.current?.focus();
    }, [step]);

    const { isPending: isSaving, mutate: save } = useMutation(crpc.auth.mcp_import.importMcpServers.mutationOptions());

    if (!enabled || !supported) {
        return null;
    }

    const verdictText: Record<RowVerdict, string> = {
        already_added: t`Already added`,
        bad_address: t`The address cannot be imported`,
        invalid_name: t`The name cannot be used`,
        may_carry_key: t`Skipped: the address may carry a key`,
        name_taken: t`Skipped: another server has this name`,
        needs_computer: t`Needs this computer: only this computer can reach the address`,
        over_limit: t`Not added now: ${MAX_IMPORT_PER_REQUEST} servers are added at a time. Import again for the rest.`,
        ready: t`Will be added switched off`,
        reserved_name: t`The name is reserved`,
    };

    const refusalText: Record<Refusal, string> = {
        busy: t`An import is still open on this computer. Finish or close it there, then ask again.`,
        expired: t`The question waited too long. Ask again.`,
        failed: t`This computer could not read those settings. Nothing was sent.`,
        no_file: t`This computer has no settings file for the agents you picked.`,
        switched_off: t`Importing is switched off on this computer. Turn on "Let the Neore app import MCP servers from this computer's agent settings" in the Computer window.`,
        too_many_files: t`Too many files to name in one question. Pick fewer agents.`,
    };

    const codeText: Record<ImportCode, string> = {
        bad_address: verdictText.bad_address,
        invalid_name: verdictText.invalid_name,
        list_full: t`Not added: the list of servers is full`,
        may_carry_key: verdictText.may_carry_key,
        name_taken: verdictText.name_taken,
        needs_computer: verdictText.needs_computer,
        reserved_name: verdictText.reserved_name,
    };

    const outcomeText = (outcome: ImportOutcome): string => {
        if (outcome.status === "written") {
            return t`Added, switched off`;
        }

        if (outcome.status === "already_added") {
            return t`Already added`;
        }

        return outcome.code === undefined ? t`Not added` : codeText[outcome.code];
    };

    const reset = () => {
        generation.current += 1;
        setStep("pick");
        setTools(new Set());
        setIsAsking(false);
        setRefusal(undefined);
        setRows([]);
        setOutcomes([]);
        setStatus("");
    };

    const changeOpen = (next: boolean) => {
        // Stays open while the save runs: its answer is about to be shown.
        if (!next && isSaving) {
            return;
        }

        setOpen(next);

        if (!next) {
            reset();
        }
    };

    const toggleTool = (id: ToolId, checked: boolean) => {
        setTools((previous) => {
            const next = new Set(previous);

            if (checked) {
                next.add(id);
            } else {
                next.delete(id);
            }

            return next;
        });
    };

    const changeScope = (value: unknown) => {
        if (value !== "user" && value !== "project") {
            return;
        }

        setScope(value);

        // A tool without a file at this level is no longer asked about.
        if (value === "user") {
            setTools((previous) => new Set([...previous].filter((id) => !PROJECT_ONLY.has(id))));
        }
    };

    const receive = (answer: Answer, mine: number) => {
        if (generation.current !== mine) {
            return;
        }

        setIsAsking(false);

        if (answer.kind === "refused") {
            setRefusal(answer.reason);

            return;
        }

        if (answer.servers.length === 0) {
            setStatus(t`No servers were sent from this computer.`);

            return;
        }

        const reviewed = reviewRows(answer.servers, servers);

        setRows(reviewed);
        focusHeading.current = true;
        setStep("review");
        // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
        // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
        setStatus(t`${plural(reviewed.length, { one: "# server was sent from this computer.", other: "# servers were sent from this computer." })}`);
    };

    const ask = () => {
        generation.current += 1;

        const mine = generation.current;

        setIsAsking(true);
        setRefusal(undefined);
        setStatus("");

        askComputer(
            scope,
            TOOLS.filter((tool) => tools.has(tool.id)).map((tool) => tool.id),
        )
            .then((answer) => {
                receive(answer, mine);

                return undefined;
            })
            .catch(() => undefined);
    };

    // No stale-answer guard here: the dialog cannot be closed or left while a save runs (`changeOpen`, the disabled Back button).
    const showSaved = (answer: { results: ReadonlyArray<ImportResult> }, sent: ReviewedRow[]) => {
        queryClient.invalidateQueries({ queryKey: crpc.auth.functions.getAIUserPreferences.queryKey({}) }).catch(() => undefined);

        const paired = pairOutcomes(sent, answer.results);

        if (paired === undefined) {
            setStatus(t`The answer did not match what was sent. Check the list of servers.`);

            return;
        }

        const written = paired.filter((outcome) => outcome.status === "written").length;

        setOutcomes(paired);
        focusHeading.current = true;
        setStep("done");
        // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
        setStatus(t`${plural(written, { one: "# server was added, switched off.", other: "# servers were added, switched off." })}`);
    };

    const addServers = (sent: ReviewedRow[]) => {
        save(
            { servers: toRequestBody(sent) },
            {
                onError: () => setStatus(t`Could not add the servers. Nothing was changed.`),
                onSuccess: (answer) => showSaved(answer, sent),
            },
        );
    };

    const toSend = rowsToSend(rows);
    const visibleTools = TOOLS.filter((tool) => scope === "project" || !PROJECT_ONLY.has(tool.id));
    const headings: Record<Step, string> = { done: t`3. Result`, pick: t`1. Which agents?`, review: t`2. Servers from your computer` };
    const heading = headings[step];

    return (
        <>
            <Button onClick={() => setOpen(true)} size="sm" variant="outline">
                <DownloadSimpleIcon aria-hidden="true" className="mr-2 size-4" />
                {t`Import from other agents`}
            </Button>
            <Dialog onOpenChange={changeOpen} open={open}>
                <DialogPopup>
                    <DialogHeader>
                        <DialogTitle>{t`Import from other agents`}</DialogTitle>
                        <DialogDescription>
                            {t`Pick the agents to look at. This computer asks you which of their servers to send; nothing leaves it until you tick them there.`}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogPanel className="space-y-4">
                        {/* Mounted empty, filled later: a region that appears with its text is not always announced. */}
                        <div className="text-muted-foreground min-h-4 text-xs" role="status">
                            {status}
                        </div>

                        <p className="text-sm font-medium outline-none" ref={headingRef} tabIndex={-1}>
                            {heading}
                        </p>

                        {step === "pick" && (
                            <>
                                <div className="space-y-1">
                                    <span className="text-sm font-medium" id={scopeLabelId}>{t`Which settings?`}</span>
                                    <RadioGroup aria-labelledby={scopeLabelId} disabled={isAsking} onValueChange={changeScope} value={scope}>
                                        <div className="flex items-center gap-2">
                                            <RadioGroupItem id={`${scopeLabelId}-user`} value="user" />
                                            <Label className="font-normal" htmlFor={`${scopeLabelId}-user`}>
                                                {t`The agent's own settings on this computer`}
                                            </Label>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <RadioGroupItem id={`${scopeLabelId}-project`} value="project" />
                                            <Label className="font-normal" htmlFor={`${scopeLabelId}-project`}>
                                                {t`The files of a folder you shared`}
                                            </Label>
                                        </div>
                                    </RadioGroup>
                                    {scope === "project" && (
                                        <p className="text-muted-foreground text-xs">
                                            {t`A server found in a folder's file is added to your whole account, not only to that folder.`}
                                        </p>
                                    )}
                                </div>
                                <div className="space-y-1">
                                    <span className="text-sm font-medium" id={toolsLabelId}>{t`Agents`}</span>
                                    <div aria-labelledby={toolsLabelId} className="space-y-1" role="group">
                                        {visibleTools.map((tool) => (
                                            <div className="flex min-h-9 items-center gap-2" key={tool.id}>
                                                <Checkbox
                                                    checked={tools.has(tool.id)}
                                                    disabled={isAsking}
                                                    id={`${toolsLabelId}-${tool.id}`}
                                                    onCheckedChange={(checked) => toggleTool(tool.id, checked)}
                                                />
                                                <Label className="font-normal" htmlFor={`${toolsLabelId}-${tool.id}`}>
                                                    {tool.label}
                                                </Label>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                {isAsking && (
                                    <p className="text-muted-foreground text-xs">{t`Waiting for you in the Computer window. Answer there; this stops waiting if you close it here.`}</p>
                                )}
                                {refusal !== undefined && (
                                    <div className="space-y-2">
                                        <p className="text-sm" role="alert">
                                            {refusalText[refusal]}
                                        </p>
                                        {refusal === "switched_off" && (
                                            <Button
                                                onClick={() => {
                                                    openNativeDeviceSettings().catch(() => undefined);
                                                }}
                                                size="sm"
                                                variant="outline"
                                            >
                                                {t`Open the Computer window`}
                                            </Button>
                                        )}
                                    </div>
                                )}
                            </>
                        )}

                        {step === "review" && (
                            <>
                                <ul aria-label={t`Servers from this computer`} className="max-h-72 space-y-1 overflow-y-auto">
                                    {rows.map((row, index) => (
                                        <li className="border-border/50 flex flex-col gap-0.5 border-b py-2 text-sm" key={`${String(index)}:${row.name}`}>
                                            <span className="flex flex-wrap items-center gap-2">
                                                <span className="font-medium break-words">{row.name === "" ? t`(no name)` : row.name}</span>
                                                <Badge className="px-1.5 py-0 text-[10px]" variant="outline">
                                                    {row.protocol.toUpperCase()}
                                                </Badge>
                                            </span>
                                            {row.shownUrl !== undefined && <span className="text-muted-foreground text-xs break-all">{row.shownUrl}</span>}
                                            <span className="text-xs">{verdictText[row.verdict]}</span>
                                        </li>
                                    ))}
                                </ul>
                                <p className="text-muted-foreground text-xs">{t`Added switched off. Sign-in and secrets are not copied.`}</p>
                            </>
                        )}

                        {step === "done" && (
                            <>
                                <ul aria-label={t`Result per server`} className="max-h-72 space-y-1 overflow-y-auto">
                                    {outcomes.map((outcome, index) => (
                                        <li className="border-border/50 flex flex-col gap-0.5 border-b py-2 text-sm" key={`${String(index)}:${outcome.name}`}>
                                            <span className="font-medium break-words">{outcome.name}</span>
                                            <span className="text-xs">{outcomeText(outcome)}</span>
                                        </li>
                                    ))}
                                </ul>
                                <p className="text-muted-foreground text-xs">{t`Added switched off. Sign-in and secrets are not copied.`}</p>
                            </>
                        )}
                    </DialogPanel>
                    <DialogFooter>
                        {step === "pick" && (
                            <DialogAction aria-busy={isAsking} disabled={isAsking || tools.size === 0} onClick={ask}>
                                {isAsking ? t`Waiting for this computer…` : t`Look on this computer`}
                            </DialogAction>
                        )}
                        {step === "review" && (
                            <>
                                <Button
                                    disabled={isSaving}
                                    onClick={() => {
                                        generation.current += 1;
                                        focusHeading.current = true;
                                        setStep("pick");
                                        setStatus("");
                                    }}
                                    variant="ghost"
                                >
                                    {t`Back`}
                                </Button>
                                <DialogAction aria-busy={isSaving} disabled={isSaving || toSend.length === 0} onClick={() => addServers(toSend)}>
                                    {/* eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion */}
                                    {t`${plural(toSend.length, { one: "Add # server switched off", other: "Add # servers switched off" })}`}
                                </DialogAction>
                            </>
                        )}
                        {step === "done" && <Button onClick={() => changeOpen(false)}>{t`Done`}</Button>}
                    </DialogFooter>
                </DialogPopup>
            </Dialog>
        </>
    );
};

export default McpImportDialog;
