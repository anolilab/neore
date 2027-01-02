/** What the picker page (`picker.ts`) and the main process say to each other, over channels of their own (`channels.ts`). */
import type { Box } from "../layout";

/** A place on the picker's view: a point, or a box the person drew. */
export interface PickerPlace {
    height?: number;
    width?: number;
    x: number;
    y: number;
}

export interface PickerOutline {
    box: Box;
    label: string;
}

export interface PickerNote {
    data: Uint8Array;
    height: number;
    id: string;
    /** Empty for the open card. */
    note: string;
    width: number;
}

export interface PickerState {
    card?: PickerNote & { place: Box; words: string[] };
    isSending: boolean;
    message: string;
    notes: PickerNote[];
}

/** What the picker's preload exposes as `window.neorePicker`. */
export interface PickerApi {
    cancel: (id: string) => Promise<void>;
    /** Pointing ends; the notes stay. */
    done: () => Promise<void>;
    handOver: () => Promise<void>;
    hover: (place: PickerPlace) => Promise<void>;
    onChanged: (handler: () => void) => void;
    onOutline: (handler: (outline: PickerOutline | undefined) => void) => void;
    pick: (place: PickerPlace) => Promise<void>;
    remove: (id: string) => Promise<void>;
    save: (id: string, note: string) => Promise<void>;
    state: () => Promise<PickerState>;
    wheel: (dx: number, dy: number) => Promise<void>;
}
