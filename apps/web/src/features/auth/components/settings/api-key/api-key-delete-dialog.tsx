"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Card } from "@neore/ui/components/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, KeyIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { use, useState } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { AuthQueryContext } from "@/features/auth/lib/auth-query-provider";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { Private } from "@/features/hiding/components/private";
import { DEFAULT_LOCALE } from "@/lib/intl/client";

import { getLocalizedError } from "../../../lib/utilities";
import type { ApiKey } from "../../../types/data-structure-types";
import type { Refetch } from "../../../types/hook-integration-types";

interface ApiKeyDeleteDialogProperties extends ComponentProps<typeof Dialog> {
    apiKey: ApiKey;
    classNames?: SettingsCardClassNames;

    refetch?: Refetch;
}

const ApiKeyDeleteDialog = ({ apiKey, classNames, onOpenChange, refetch, ...properties }: ApiKeyDeleteDialogProperties) => {
    const {
        mutators: { deleteApiKey },
        toast,
    } = useAuth();
    const { i18n, t } = useLingui();
    const { listApiKeysKey } = use(AuthQueryContext);
    const queryClient = useQueryClient();

    const [isLoading, setIsLoading] = useState(false);

    const handleDelete = async () => {
        setIsLoading(true);

        try {
            await deleteApiKey({ keyId: apiKey.id });
            await queryClient.invalidateQueries({ queryKey: listApiKeysKey });
            await refetch?.();
            onOpenChange?.(false);
        } catch (error) {
            toast({
                message: getLocalizedError({ error, t }),
                variant: "error",
            });
        }

        setIsLoading(false);
    };

    // Format expiration date or show "Never expires"
    const formatExpiration = () => {
        if (!apiKey.expiresAt) {
            return t`Never expires`;
        }

        const date = new Date(apiKey.expiresAt).toLocaleDateString(i18n.locale ?? DEFAULT_LOCALE, {
            day: "numeric",
            month: "short",
            year: "numeric",
        });

        return t`Expires ${date}`;
    };

    return (
        <Dialog onOpenChange={onOpenChange} {...properties}>
            <DialogContent className={classNames?.dialog?.content}>
                <DialogHeader className={classNames?.dialog?.header}>
                    <DialogTitle className={cn("text-lg md:text-xl", classNames?.title)}>{t`Delete API key`}</DialogTitle>

                    <DialogDescription className={cn("text-xs md:text-sm", classNames?.description)}>
                        {t`Are you sure you want to delete this API key? Anything using it, such as a script or an MCP client, is refused from its next request on. This action cannot be undone.`}
                    </DialogDescription>
                </DialogHeader>

                <Card className={cn("my-2 flex-row items-center gap-3 px-4 py-3", classNames?.cell)}>
                    <KeyIcon className={cn("size-4", classNames?.icon)} />

                    <div className="flex flex-col">
                        <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold">{apiKey.name}</span>

                            <span className="text-muted-foreground text-sm">
                                <Private label={t`API key`}>
                                    {apiKey.start}
                                    ******
                                </Private>
                            </span>
                        </div>

                        <div className="text-muted-foreground text-xs">{formatExpiration()}</div>
                    </div>
                </Card>

                <DialogFooter className={classNames?.dialog?.footer}>
                    <Button
                        className={cn(classNames?.button, classNames?.secondaryButton)}
                        disabled={isLoading}
                        onClick={() => onOpenChange?.(false)}
                        type="button"
                        variant="secondary"
                    >
                        {t`Cancel`}
                    </Button>

                    <DialogAction
                        className={cn(classNames?.button, classNames?.destructiveButton)}
                        disabled={isLoading}
                        onClick={handleDelete}
                        type="button"
                        variant="destructive"
                    >
                        {isLoading && <CircleNotchIcon className="animate-spin" />}
                        {t`Delete`}
                    </DialogAction>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default ApiKeyDeleteDialog;
