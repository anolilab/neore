import type { ReactNode } from "react";
import { Component } from "react";

import { holdPlace, isInView, scrollerOf } from "../lib/hold-place";

interface KeepInPlaceProps {
    children: ReactNode;
    className?: string;
    /** Changes with the rows and their order. */
    order: string;
    /** The row the person is in, among those of the list; the first one in view when this names none. */
    rowInUse: (list: HTMLElement) => Element | null | undefined;
}

/**
 * A list whose rows can come in above others, as pages arrive: the row the person is in keeps its place on the screen
 * (`holdPlace`). A class, since only `getSnapshotBeforeUpdate` can measure before the rows move.
 */
class KeepInPlace extends Component<KeepInPlaceProps> {
    private list: HTMLUListElement | null = null;

    public override getSnapshotBeforeUpdate(previous: KeepInPlaceProps): (() => void) | null {
        const { order, rowInUse } = this.props;

        if (this.list === null || previous.order === order) {
            return null;
        }

        const scroller = scrollerOf(this.list);
        const inUse = rowInUse(this.list);
        const isListStartInView = this.list.getBoundingClientRect().top >= Math.max(scroller.getBoundingClientRect().top, 0);
        const firstInView = isListStartInView ? undefined : [...this.list.children].find((row) => isInView(row, scroller));
        const row = inUse && isInView(inUse, scroller) ? inUse : firstInView;

        return row ? holdPlace(row) : null;
    }

    public override componentDidUpdate(_previous: KeepInPlaceProps, _state: unknown, restore: (() => void) | null): void {
        restore?.();
    }

    public override render(): ReactNode {
        const { children, className } = this.props;

        return (
            <ul
                className={className}
                ref={(list) => {
                    this.list = list;
                }}
            >
                {children}
            </ul>
        );
    }
}

export default KeepInPlace;
