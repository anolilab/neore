"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { UploadSimpleIcon } from "@phosphor-icons/react";

const UploadButton = () => {
    const { t } = useLingui();

    return (
        <Button aria-label={t`Upload`} onClick={() => document.querySelector<HTMLInputElement>("#upload-files")?.click()} size="icon" variant="outline">
            <UploadSimpleIcon aria-hidden="true" size={17} />
        </Button>
    );
};

export default UploadButton;
