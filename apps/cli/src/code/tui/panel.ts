/** A list to choose from, in the place of the transcript: the models, the sessions, the background processes. Pure. */
import type { Key } from "./keys";
import type { Span } from "./style";
import { span } from "./style";
import { clean, fit, label } from "./text";

export interface PanelItem {
    /** Said before the name, in this program's own words. */
    detail?: string;
    /** The name is the agent's word (or a saved message): it stands behind the `|` of the transcript. */
    name: string;
    value: string;
}

export type PanelPress = { kind: "choose"; value: string } | { kind: "close" } | { kind: "ignored" } | { kind: "moved" } | { kind: "stop"; value: string };

export interface PanelOptions {
    /** Ctrl-X does something with the chosen item (stops a process); said in the hint. */
    canStop?: boolean;
    empty: string;
    /** What Enter does, for the hint; without it Enter closes the list. */
    enter?: string;
    title: string;
}

export class Panel {
    private filter = "";

    /** It has shown something to choose from. */
    private hasItems: boolean;

    private items: PanelItem[] = [];

    private selected = 0;

    public constructor(
        public readonly options: PanelOptions,
        items: PanelItem[],
        current?: string,
    ) {
        this.items = items;
        this.hasItems = items.length > 0;
        this.selected = Math.max(
            0,
            items.findIndex((item) => item.value === current),
        );
    }

    public nameOf(value: string): string {
        return this.items.find((item) => item.value === value)?.name ?? "";
    }

    /** New items for the same list. When the chosen one is gone nothing is chosen: a key must not mean another one. */
    public update(items: PanelItem[]): void {
        const value = this.shown[this.selected]?.value;

        this.items = items;
        this.selected = this.hasItems ? this.shown.findIndex((item) => item.value === value) : 0;
        this.hasItems ||= items.length > 0;
    }

    /** Typed letters narrow the list. */
    public type(text: string): void {
        this.filter = (this.filter + clean(text).replaceAll("\n", "")).slice(0, 80);
        this.selected = 0;
    }

    public press(key: Key): PanelPress {
        if (key.name === "escape") {
            return { kind: "close" };
        }

        const { shown } = this;
        const value = shown[this.selected]?.value;

        if (key.name === "enter") {
            if (value === undefined && shown.length > 0) {
                return { kind: "ignored" };
            }

            return value === undefined || this.options.enter === undefined ? { kind: "close" } : { kind: "choose", value };
        }

        if (value !== undefined && key.ctrl && key.name === "x" && this.options.canStop) {
            return { kind: "stop", value };
        }

        if (key.name === "backspace") {
            this.filter = [...this.filter].slice(0, -1).join("");
            this.selected = 0;

            return { kind: "moved" };
        }

        const moves: Record<string, number> = { down: 1, end: shown.length, home: -shown.length, pagedown: 10, pageup: -10, up: -1 };
        const move = moves[key.name];

        if (move === undefined || key.ctrl || key.alt) {
            return { kind: "ignored" };
        }

        this.selected = Math.max(0, Math.min(shown.length - 1, this.selected + move));

        return { kind: "moved" };
    }

    public frame(columns: number, rows: number): Span[][] {
        const { canStop, empty, enter, title } = this.options;
        const { shown } = this;
        const hint = [...(enter === undefined ? [] : [`Enter ${enter}`]), ...(canStop ? ["Ctrl-X stop it"] : []), "Esc close"].join(", ");
        const head: Span[][] = [
            [span(fit(title, columns), "heading")],
            [span(fit(hint, columns), "dim")],
            [span(fit(this.filter === "" ? "Type to narrow the list" : `Narrowed to: ${this.filter}`, columns), "dim")],
        ];
        const height = Math.max(1, rows - head.length);
        const top = Math.max(0, Math.min(this.selected - Math.floor(height / 2), shown.length - height));
        const list = shown.slice(top, top + height).map((item, index): Span[] => {
            const isSelected = top + index === this.selected;
            // What this program says of it comes first: nothing in the name can pass for it, or push it out.
            const detail = item.detail === undefined ? "" : `${item.detail} `;
            const name = fit(label(item.name, 300), Math.max(4, columns - 4 - detail.length));

            return [span(isSelected ? "> " : "  ", "strong"), span(detail, "dim"), span("| ", "accent"), span(name, isSelected ? "reverse" : "plain")];
        });

        return [...head, ...(list.length === 0 ? [[span(fit(this.filter === "" ? empty : "Nothing matches.", columns))]] : list)].slice(0, rows);
    }

    private get shown(): PanelItem[] {
        const wanted = this.filter.toLowerCase();

        return wanted === "" ? this.items : this.items.filter((item) => `${item.name} ${item.value}`.toLowerCase().includes(wanted));
    }
}
