import cn from "@ui/utils/cn";
import type * as React from "react";

type StatusMessageProps = React.ComponentProps<"div"> & { as?: "div" | "p" | "span" | "ul" };

/**
 * A live region that is on the page before it has a message. A screen reader announces text that is added to a region it already
 * knows; a region that appears together with its text is often skipped. Put the condition inside, not around it:
 * `<StatusMessage>{failed && t`Could not save.`}</StatusMessage>`.
 *
 * While it is empty it is clipped to a 1 px box out of the flow (`sr-only`), so it leaves no gap, margin or padding. `empty:hidden`
 * would not do: a `display: none` region is out of the accessibility tree, so it is not there when the text arrives. Everything that
 * belongs to the message, an icon or a space included, goes inside the condition, or the region is never empty.
 */
const StatusMessage = ({ as: Tag = "p", className, ...props }: StatusMessageProps) => {
    const Element = Tag as "div";

    return <Element className={cn(className, "empty:sr-only")} role="status" {...props} />;
};

export { StatusMessage };
