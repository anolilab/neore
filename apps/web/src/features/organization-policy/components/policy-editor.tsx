import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import { Label } from "@neore/ui/components/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { Textarea } from "@neore/ui/components/textarea";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useCRPC } from "@/lib/lunora/crpc";

import { checkDocument, documentText } from "../lib/policy-draft";
import PolicyForm from "./policy-form";

interface PolicyEditorProperties {
    className?: string;
    classNames?: SettingsCardClassNames;
    /** Reads the stored policy again, which comes back as `stored`. */
    onReload: () => Promise<unknown>;
    /** The stored policy as last read. The editor takes a newer one by itself only while nothing was typed. */
    stored: StoredPolicy;
}

export interface StoredPolicy {
    /** The document's text, or the empty policy's when none is stored. */
    document: string;
    /** 0 when none is stored. */
    revision: number;
    /** A policy is stored and cannot be read: its limits hold at their strictest until a readable one is saved. */
    unreadable?: boolean;
}

/** A file larger than this is no policy: it is not read. */
const MAX_FILE_BYTES = 1_000_000;

const isConflict = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "CONFLICT";

/** The owner's editor: the form and the document are two views of one text, checked here as the server checks it before a save. */
const PolicyEditor: FC<PolicyEditorProperties> = ({ className, classNames, onReload, stored }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const id = useId();
    const fileInput = useRef<HTMLInputElement>(null);
    // What the text started from. Another owner's save must not replace what is being typed, so a newer `stored` waits for a decision.
    const [opened, setOpened] = useState(stored);
    const [text, setText] = useState(stored.document);
    const [view, setView] = useState<"document" | "form">("form");
    const save = useMutation(crpc.auth.organization_policy.setOrganizationPolicy.mutationOptions());
    const checked = checkDocument(text);
    const isChanged = text !== opened.document;
    // After a save `stored` is the older one until it is read again.
    const isNewerStored = stored.revision > opened.revision;
    const isOutdated = isChanged && (isNewerStored || isConflict(save.error));

    if (isNewerStored && !isChanged) {
        setOpened(stored);
        setText(stored.document);
    }

    const submit = async (): Promise<void> => {
        let revision: number;

        try {
            ({ revision } = await save.mutateAsync({ document: text, expectedRevision: opened.revision }));
        } catch (error) {
            // The text stays: reading the newer policy would drop what the owner wrote.
            if (!isConflict(error)) {
                toast.error(error instanceof Error ? error.message : t`The policy could not be saved.`);
            }

            return;
        }

        setOpened({ document: text, revision });
        toast.success(t`Organization policy saved`);
        await Promise.all([onReload(), queryClient.invalidateQueries({ queryKey: crpc.auth.organization_policy.getTelemetryPolicy.queryKey({}) })]);
    };

    return (
        <SettingsCard
            action={submit}
            actionLabel={t`Save`}
            className={className}
            classNames={classNames}
            description={t`What every member may do in this organization. Switching to another organization or to the personal space leaves it.`}
            disabled={!checked.ok || (!isChanged && !opened.unreadable) || isOutdated || save.isPending}
            isSubmitting={save.isPending}
            title={t`Organization policy`}
        >
            <CardContent className="flex flex-col gap-3">
                {opened.unreadable && (
                    <p className="text-destructive pt-3 text-sm" role="alert">
                        {t`The stored policy cannot be read, so its limits hold at their strictest. Correct it under Document and save, or replace it.`}
                    </p>
                )}
                {isOutdated && (
                    <div className="flex flex-wrap items-center gap-3 pt-3" role="alert">
                        <p className="text-destructive text-sm">
                            {t`Someone saved a newer policy after you opened this one, so yours cannot be saved. Copy what you need from Document, then load the newer one.`}
                        </p>
                        <Button
                            onClick={async () => {
                                // With nothing typed, the newer policy is taken as soon as it is read.
                                setText(opened.document);
                                save.reset();
                                await onReload();
                            }}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {t`Load the newer policy`}
                        </Button>
                    </div>
                )}
                <Tabs onValueChange={(next: string) => setView(next === "document" ? "document" : "form")} value={view}>
                    <TabsList>
                        <TabsTrigger value="form">{t`Settings`}</TabsTrigger>
                        <TabsTrigger value="document">{t`Document`}</TabsTrigger>
                    </TabsList>

                    <TabsContent value="form">
                        {checked.ok ? (
                            <PolicyForm
                                disabled={save.isPending}
                                onChange={(policy) => {
                                    setText(documentText(policy));
                                }}
                                policy={checked.policy}
                            />
                        ) : (
                            <p className="text-muted-foreground py-3 text-sm">{t`The document has an error. Fix it under Document first.`}</p>
                        )}
                    </TabsContent>

                    <TabsContent className="flex flex-col gap-3 py-3" value="document">
                        <Label htmlFor={`${id}-document`}>{t`Policy document (JSON)`}</Label>
                        <Textarea
                            aria-describedby={`${id}-check`}
                            aria-invalid={!checked.ok}
                            className="font-mono text-xs"
                            disabled={save.isPending}
                            id={`${id}-document`}
                            onChange={(event) => {
                                setText(event.target.value);
                            }}
                            rows={14}
                            spellCheck={false}
                            value={text}
                        />
                        <p className={checked.ok ? "text-muted-foreground text-xs" : "text-destructive text-xs"} id={`${id}-check`} role="status">
                            {checked.ok ? t`The document is valid.` : checked.error}
                        </p>
                        <div className="flex flex-wrap items-center gap-3">
                            <input
                                accept="application/json,.json"
                                aria-label={t`Policy file`}
                                className="sr-only"
                                // Emptied first, so the same file can be chosen again after it was changed on disk.
                                onChange={async (event) => {
                                    const file = event.target.files?.[0];

                                    if (file && file.size > MAX_FILE_BYTES) {
                                        toast.error(t`This file is too large to be a policy.`);
                                    } else if (file) {
                                        setText(await file.text());
                                    }
                                }}
                                onClick={() => {
                                    if (fileInput.current) {
                                        fileInput.current.value = "";
                                    }
                                }}
                                ref={fileInput}
                                tabIndex={-1}
                                type="file"
                            />
                            <Button disabled={save.isPending} onClick={() => fileInput.current?.click()} size="sm" type="button" variant="outline">
                                {t`Load a file`}
                            </Button>
                            <p className="text-muted-foreground text-xs">
                                {t`Nothing changes until you save. Check a file in the terminal with:`} <code>neore policy check</code>
                            </p>
                        </div>
                    </TabsContent>
                </Tabs>
            </CardContent>
        </SettingsCard>
    );
};

export default PolicyEditor;
