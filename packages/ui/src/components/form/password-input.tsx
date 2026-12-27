"use client";

import { useLingui } from "@lingui/react/macro";
import { EyeIcon, EyeSlashIcon } from "@phosphor-icons/react";
import type { ComponentProps } from "react";
import { useState } from "react";

import cn from "../../utils/cn";
import { Button } from "../button";
import { Input } from "../input";

const PasswordInput = ({ className, enableToggle, onChange, ...properties }: ComponentProps<typeof Input> & { enableToggle?: boolean }) => {
    const { t } = useLingui();
    const [disabled, setDisabled] = useState(true);
    const [isVisible, setIsVisible] = useState(false);

    return (
        <div className="relative">
            <Input
                className={cn(enableToggle && "pe-10", className)}
                {...properties}
                onChange={(event) => {
                    setDisabled(!event.target.value);
                    onChange?.(event);
                }}
                type={isVisible && enableToggle ? "text" : "password"}
            />

            {enableToggle && (
                <>
                    <Button
                        aria-label={isVisible ? t`Hide password` : t`Show password`}
                        className="absolute inset-y-0 end-1 my-auto bg-transparent! pointer-coarse:end-0 pointer-coarse:size-11"
                        disabled={disabled}
                        onClick={() => {
                            setIsVisible(!isVisible);
                        }}
                        size="icon"
                        type="button"
                        variant="ghost"
                    >
                        {isVisible ? <EyeIcon /> : <EyeSlashIcon />}
                    </Button>

                    <style>
                        {`
                        .hide-password-toggle::-ms-reveal,
                        .hide-password-toggle::-ms-clear {
                            visibility: hidden;
                            pointer-events: none;
                            display: none;
                        }
                    `}
                    </style>
                </>
            )}
        </div>
    );
};

export default PasswordInput;
