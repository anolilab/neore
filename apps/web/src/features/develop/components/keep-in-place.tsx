import type { ReactNode } from "react";
import { Component } from "react";

interface KeepInPlaceProps {
    children: ReactNode;
    className?: string;
    /** Changes with the rows and their order. */
    order: string;
    /** The row the person is in, among those of the list; the first one in view when this names none. */
    rowInUse: (list: HTMLElement) => Element | null | undefined;
}

interface Place {
    row: Element;
    top: number;
}

const scrollerOf = (element: Element): Element => {
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight && ["auto", "scroll"].includes(getComputedStyle(parent).overflowY)) {
            return parent;
        }
    }

    return document.documentElement;
};

/**
 * A list whose rows can come in above others, as pages arrive: the row the person is in keeps its place on the screen. Browsers do this
 * themselves only for some insertions, and Safari for none. A class, since only `getSnapshotBeforeUpdate` can measure before the rows move.
 */
class KeepInPlace extends Component<KeepInPlaceProps> {
    private list: HTMLUListElement | null = null;

    public override getSnapshotBeforeUpdate(previous: KeepInPlaceProps): Place | null {
        const { order, rowInUse } = this.props;

        if (this.list === null || previous.order === order) {
            return null;
        }

        const view = scrollerOf(this.list).getBoundingClientRect();
        const isInView = (row: Element): boolean => {
            const { bottom, top } = row.getBoundingClientRect();

            return bottom > Math.max(view.top, 0) && top < Math.min(view.bottom, document.documentElement.clientHeight);
        };
        const inUse = rowInUse(this.list);
        const isListStartInView = this.list.getBoundingClientRect().top >= Math.max(view.top, 0);
        const firstInView = isListStartInView ? undefined : [...this.list.children].find((row) => isInView(row));
        const row = inUse && isInView(inUse) ? inUse : firstInView;

        return row ? { row, top: row.getBoundingClientRect().top } : null;
    }

    public override componentDidUpdate(_previous: KeepInPlaceProps, _state: unknown, place: Place | null): void {
        if (place === null || !place.row.isConnected) {
            return;
        }

        const restore = (): void => {
            const moved = place.row.getBoundingClientRect().top - place.top;

            if (Math.abs(moved) >= 1) {
                scrollerOf(place.row).scrollTop += moved;
            }
        };

        restore();
        // The browser's own correction, where it makes one, comes with the next frame.
        requestAnimationFrame(restore);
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
