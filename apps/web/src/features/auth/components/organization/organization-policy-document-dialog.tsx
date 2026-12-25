import { useLingui } from "@lingui/react/macro";
import type { OrganizationPolicy } from "@neore/ai/organization-policy";
import { MAX_POLICY_CHARS, parseOrganizationPolicyForSave } from "@neore/ai/organization-policy";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Textarea } from "@neore/ui/components/textarea";
import { useId, useRef, useState } from "react";

interface OrganizationPolicyDocumentDialogProperties {
    /** Hands the checked policy to the form behind the dialog. Nothing is saved by it. */
    onApply: (policy: OrganizationPolicy) => void;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    /** The policy as the form has it now, unsaved edits included. */
    policy: OrganizationPolicy;
}

const OrganizationPolicyDocumentBody = ({ onApply, onOpenChange, policy }: Omit<OrganizationPolicyDocumentDialogProperties, "open">) => {
    const { t } = useLingui();
    const id = useId();
    const [text, setText] = useState(() => JSON.stringify(policy, null, 2));
    const [fileError, setFileError] = useState<string | null>(null);
    const lastFile = useRef<File | null>(null);
    // The check a save applies on the server too.
    const checked = parseOrganizationPolicyForSave(text);
    const ignored = checked.ok ? (checked.ignoredSettings ?? []).join(", ") : "";

    const loadFile = async (file: File): Promise<void> => {
        lastFile.current = file;

        // A character is never less than one byte in UTF-8 and never more than four, so a larger file cannot be a policy.
        if (file.size > MAX_POLICY_CHARS * 4) {
            setFileError(t`The file is too large for a policy.`);

            return;
        }

        try {
            const loaded = await file.text();

            // Another file was chosen while this one was read.
            if (lastFile.current === file) {
                setText(loaded);
                setFileError(null);
            }
        } catch {
            setFileError(t`The file could not be read.`);
        }
    };

    return (
        <DialogContent className="max-w-2xl">
            <DialogHeader>
                <DialogTitle>{t`Edit the policy as JSON`}</DialogTitle>
                <DialogDescription>{t`The whole policy as one document, to keep in a file or copy to another organization. Nothing changes until you save the policy.`}</DialogDescription>
            </DialogHeader>
            <form
                className="contents"
                noValidate
                onSubmit={(event) => {
                    event.preventDefault();

                    if (checked.ok) {
                        onApply(checked.policy);
                        onOpenChange(false);
                    }
                }}
            >
                <DialogPanel>
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <Label htmlFor={`${id}-file`}>{t`Load from a file`}</Label>
                            <Input
                                accept="application/json,.json"
                                aria-describedby={fileError === null ? undefined : `${id}-file-error`}
                                id={`${id}-file`}
                                onChange={(event) => {
                                    const file = event.target.files?.[0];

                                    if (file) {
                                        void loadFile(file);
                                    }
                                }}
                                // The same file can be chosen again after it changed on disk.
                                onClick={(event) => {
                                    const input = event.currentTarget;

                                    input.value = "";
                                }}
                                type="file"
                            />
                            {fileError !== null && (
                                <p className="text-destructive text-xs" id={`${id}-file-error`} role="alert">
                                    {fileError}
                                </p>
                            )}
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor={`${id}-document`}>{t`Policy document`}</Label>
                            <Textarea
                                aria-describedby={`${id}-check`}
                                aria-invalid={!checked.ok}
                                className="font-mono text-xs"
                                id={`${id}-document`}
                                onChange={(event) => setText(event.target.value)}
                                rows={14}
                                spellCheck={false}
                                value={text}
                            />
                            <p className={checked.ok ? "text-muted-foreground text-xs" : "text-destructive text-xs"} id={`${id}-check`} role="status">
                                {checked.ok ? t`The document is valid.` : checked.error}
                            </p>
                            {ignored !== "" && (
                                <p className="text-warning-foreground text-xs" role="status">{t`No longer used, and left out of the policy: ${ignored}.`}</p>
                            )}
                        </div>
                    </div>
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <Button onClick={() => onOpenChange(false)} type="button" variant="outline">
                        {t`Cancel`}
                    </Button>
                    <Button disabled={!checked.ok} type="submit">
                        {t`Use this document`}
                    </Button>
                </DialogFooter>
            </form>
        </DialogContent>
    );
};

const OrganizationPolicyDocumentDialog = ({ open, ...properties }: OrganizationPolicyDocumentDialogProperties) => (
    <Dialog onOpenChange={properties.onOpenChange} open={open}>
        {open && <OrganizationPolicyDocumentBody {...properties} />}
    </Dialog>
);

export default OrganizationPolicyDocumentDialog;
