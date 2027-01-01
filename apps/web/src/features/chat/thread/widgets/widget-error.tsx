import type { FC, ReactNode } from "react";

/** What a widget shows in place of its card when the tool brought nothing back. */
const WidgetError: FC<{ children: ReactNode }> = ({ children }) => (
    <div className="border-destructive/30 bg-destructive/10 my-2 w-full max-w-sm overflow-hidden rounded-xl border p-4">
        <p className="text-destructive text-sm">{children}</p>
    </div>
);

export default WidgetError;
