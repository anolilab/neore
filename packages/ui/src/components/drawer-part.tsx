import * as React from "react";

import type { DrawerClose, DrawerTrigger } from "./drawer";

/**
 * A trigger or close button of a responsive popup, as the sheet's own. It takes the Base UI part's props: the element in
 * `render`, which vaul does not know, becomes the button and gets everything given beside it. Without `children`, it
 * keeps its own. A `className` function has no counterpart in vaul and is left out.
 */
const DrawerPart = ({
    as: Part,
    children,
    className,
    render,
    ...props
}: {
    as: typeof DrawerClose | typeof DrawerTrigger;
    children?: React.ReactNode;
    className?: unknown;
    render?: unknown;
}) => {
    const element = React.isValidElement(render) ? render : undefined;

    return (
        <Part {...props} asChild={element !== undefined} className={typeof className === "string" ? className : undefined}>
            {element && children !== undefined ? React.cloneElement(element, undefined, children) : (element ?? children)}
        </Part>
    );
};

export default DrawerPart;
