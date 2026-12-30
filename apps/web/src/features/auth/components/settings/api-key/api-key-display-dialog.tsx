"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import cn from "@neore/ui/utils/cn";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import type { ComponentProps } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { Private } from "@/features/hiding/components/private";

import McpConfigSnippet from "./mcp-config-snippet";
import useCopyToClipboard from "./use-copy-to-clipboard";

interface APIKeyDisplayDialogProperties extends ComponentProps<typeof Dialog> {
    apiKey: string;

    classNames?: SettingsCardClassNames;
}

const APIKeyDisplayDialog = ({ apiKey, classNames, onOpenChange, ...properties }: APIKeyDisplayDialogProperties) => {
    const { t } = useLingui();
    const { copied, copy } = useCopyToClipboard();

    return (
        <Dialog onOpenChange={onOpenChange} {...properties}>
            <DialogContent className={classNames?.dialog?.content}>
                <DialogHeader className={classNames?.dialog?.header}>
                    <DialogTitle className={cn("text-lg md:text-xl", classNames?.title)}>{t`API Key Created`}</DialogTitle>

                    <DialogDescription className={cn("text-xs md:text-sm", classNames?.description)}>
                        {t`Your API key has been created successfully. Make sure to copy it now as you won't be able to see it again.`}
                    </DialogDescription>
                </DialogHeader>

                <DialogPanel className="space-y-4">
                    <div className="bg-muted rounded-md p-4 font-mono text-sm break-all">
                        <Private label={t`API key`}>{apiKey}</Private>
                    </div>

                    {apiKey && <McpConfigSnippet apiKey={apiKey} />}
                </DialogPanel>

                <DialogFooter className={classNames?.dialog?.footer}>
                    <Button className={cn(classNames?.button, classNames?.outlineButton)} onClick={() => copy(apiKey)} type="button" variant="outline">
                        {copied ? (
                            <>
                                <CheckIcon className={classNames?.icon} />
                                {t`Copied to clipboard`}
                            </>
                        ) : (
                            <>
                                <CopyIcon className={classNames?.icon} />
                                {t`Copy to clipboard`}
                            </>
                        )}
                    </Button>

                    <span aria-live="polite" className="sr-only" role="status">
                        {copied ? t`Copied to clipboard` : ""}
                    </span>

                    <DialogAction
                        className={cn(classNames?.button, classNames?.primaryButton)}
                        onClick={() => onOpenChange?.(false)}
                        shortcut="mod-enter"
                        type="button"
                        variant="default"
                    >
                        {t`Done`}
                    </DialogAction>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default APIKeyDisplayDialog;
