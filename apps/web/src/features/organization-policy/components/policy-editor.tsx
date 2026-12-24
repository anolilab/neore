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
    /** The stored document's text, or the empty policy's when none is stored. */
    initialText: string;
    /** Reads the stored policy again; a newer one starts the editor over. */
    onReload: () => Promise<unknown>;
    /** The revision the text was read at; 0 when none is stored. */
    revision: number;
}

const isConflict = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "CONFLICT";

/** The owner's editor: the form and the document are two views of one text, checked here as the server checks it before a save. */
const PolicyEditor: FC<PolicyEditorProperties> = ({ className, classNames, initialText, onReload, revision }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const id = useId();
    const fileInput = useRef<HTMLInputElement>(null);
    const [text, setText] = useState(initialText);
    const [view, setView] = useState<"document" | "form">("form");
    const save = useMutation(crpc.auth.organization_policy.setOrganizationPolicy.mutationOptions());
    const checked = checkDocument(text);
    const isOutdated = isConflict(save.error);

    const submit = async (): Promise<void> => {
        try {
            await save.mutateAsync({ document: text, expectedRevision: revision });
        } catch (error) {
            // The text stays: reading the newer policy would drop what the owner wrote.
            if (!isConflict(error)) {
                toast.error(error instanceof Error ? error.message : t`The policy could not be saved.`);
            }

            return;
        }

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
            disabled={!checked.ok || text === initialText || save.isPending}
            isSubmitting={save.isPending}
            title={t`Organization policy`}
        >
            <CardContent className="flex flex-col gap-3">
                {isOutdated && (
                    <div className="flex flex-wrap items-center gap-3 pt-3" role="alert">
                        <p className="text-destructive text-sm">
                            {t`Someone saved a newer policy after you opened this one, so yours was not saved. Copy what you need from Document, then load the newer one.`}
                        </p>
                        <Button
                            onClick={async () => {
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

                                    if (file) {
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
