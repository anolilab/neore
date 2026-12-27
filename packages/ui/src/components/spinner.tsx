import { useLingui } from "@lingui/react/macro";
import { CircleNotchIcon } from "@phosphor-icons/react";
import cn from "@ui/utils/cn";

const Spinner = ({ className, ...props }: React.ComponentProps<"svg">) => {
    const { t } = useLingui();

    return <CircleNotchIcon aria-hidden={false} aria-label={t`Loading`} className={cn("size-4 animate-spin", className)} role="status" {...props} />;
};

export { Spinner };
