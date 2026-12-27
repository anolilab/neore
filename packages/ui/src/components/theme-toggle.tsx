import { useLingui } from "@lingui/react/macro";
import { MoonIcon, SunIcon } from "@phosphor-icons/react";
import { useTheme } from "next-themes";

import cn from "../utils/cn";
import { Button } from "./button";

const ModeToggle = ({ className }: { className?: string }) => {
    const { t } = useLingui();
    // The theme on screen, not the stored choice: with "system" stored, the stored value says nothing about what is shown.
    const { resolvedTheme: theme, setTheme } = useTheme();

    const toggleTheme = () => {
        setTheme(theme === "dark" ? "light" : "dark");
    };

    return (
        <Button className={cn("relative size-6 overflow-hidden", className)} onClick={toggleTheme} size="icon" variant="ghost">
            <SunIcon
                className={cn("absolute scale-100 rotate-0 transform opacity-100 transition-all duration-200 ease-in-out", {
                    "scale-0 rotate-90 opacity-0": theme === "dark",
                })}
            />
            <MoonIcon
                className={cn("absolute scale-0 -rotate-90 transform opacity-0 transition-all duration-200 ease-in-out", {
                    "scale-100 rotate-0 opacity-100": theme === "dark",
                })}
            />
            <span className="sr-only">{t`Toggle theme`}</span>
        </Button>
    );
};

export default ModeToggle;
