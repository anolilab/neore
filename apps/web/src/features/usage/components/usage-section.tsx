"use client";

import type { FC, ReactNode } from "react";
import { useId } from "react";

/** A part of the usage page: a heading and what it is about, straight on the page. In Settings the same tables stand in a card. */
const UsageSection: FC<{ children?: ReactNode; description?: ReactNode; title?: ReactNode }> = ({ children, description, title }) => {
    const id = useId();

    return (
        <section
            aria-labelledby={id}
            className="[&_table]:text-sm [&_td:first-child]:ps-0 [&_td:last-child]:pe-0 [&_th]:text-xs [&_th:first-child]:ps-0 [&_th[scope=row]]:text-sm"
        >
            <h2 className="text-sm font-medium" id={id}>
                {title}
            </h2>
            <p className="text-muted-foreground text-xs">{description}</p>
            {children}
        </section>
    );
};

export default UsageSection;
