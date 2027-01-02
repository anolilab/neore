/**
 * The picker: a see-through view of ours over a page the person points at. It takes the mouse, the keys and the wheel, asks the main process
 * what is under a place, and draws the outline, the card of a note and the notes that wait. It reaches the main process only through
 * `window.neorePicker`. What a page says comes back through it, and is shown as text.
 */
import type { PickerApi, PickerNote, PickerOutline, PickerState } from "./picker-api";

const api = (globalThis as unknown as { neorePicker: PickerApi }).neorePicker;

const $ = <Found extends Element = HTMLElement>(id: string): Found => {
    const element = document.querySelector<Found>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

/** Our view, as large as the page it lies over. */
const view = document.documentElement;
const surface = $<HTMLElement>("surface");
const outlineBox = $<HTMLElement>("outline");
const label = $<HTMLElement>("label");
const cross = $<HTMLElement>("cross");
const announce = $<HTMLElement>("announce");
const card = $<HTMLFormElement>("card");
const note = $<HTMLTextAreaElement>("note");
const add = $<HTMLButtonElement>("add");
const handOver = $<HTMLButtonElement>("hand-over");

/** Further than this a press is a box the person draws, not a click. */
const DRAG = 6;
const STEP = 10;
const LONG_STEP = 50;

const now: {
    /** The cross the keys move. */
    at?: { x: number; y: number };
    card?: string;
    /** Where a box starts, drawn with the mouse or with Space. */
    from?: { x: number; y: number };
    isKeyboard: boolean;
    notes: number;
    outline?: PickerOutline;
} = { isKeyboard: false, notes: 0 };

const place = (element: HTMLElement, box: { height: number; width: number; x: number; y: number }): void => {
    Object.assign(element.style, { height: `${String(box.height)}px`, left: `${String(box.x)}px`, top: `${String(box.y)}px`, width: `${String(box.width)}px` });
};

const boxBetween = (from: { x: number; y: number }, to: { x: number; y: number }): { height: number; width: number; x: number; y: number } => {
    return { height: Math.abs(to.y - from.y), width: Math.abs(to.x - from.x), x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) };
};

const showOutline = (): void => {
    const { outline } = now;

    outlineBox.hidden = outline === undefined && now.from === undefined;
    label.hidden = outline === undefined || now.from !== undefined;

    if (outline === undefined) {
        return;
    }

    place(outlineBox, outline.box);
    label.textContent = outline.label;

    const below = outline.box.y + outline.box.height + 4;

    label.style.left = `${String(Math.max(0, Math.min(outline.box.x, view.clientWidth - label.offsetWidth)))}px`;
    label.style.top = `${String(below + label.offsetHeight > view.clientHeight ? Math.max(0, outline.box.y - label.offsetHeight - 4) : below)}px`;
};

const drawBox = (to: { x: number; y: number }): void => {
    if (now.from === undefined) {
        return;
    }

    outlineBox.hidden = false;
    label.hidden = true;
    place(outlineBox, boxBetween(now.from, to));
};

/** One message to the main process for each drawn frame at most; of a hover the newest place, of the wheel the sum. */
const waiting: { frame: number; hover?: { x: number; y: number }; wheel: { x: number; y: number } } = { frame: 0, wheel: { x: 0, y: 0 } };

const send = (): void => {
    if (waiting.frame !== 0) {
        return;
    }

    waiting.frame = requestAnimationFrame(() => {
        waiting.frame = 0;

        if (waiting.wheel.x !== 0 || waiting.wheel.y !== 0) {
            api.wheel(waiting.wheel.x, waiting.wheel.y);
            waiting.wheel = { x: 0, y: 0 };
        }

        if (waiting.hover !== undefined) {
            api.hover(waiting.hover);
            waiting.hover = undefined;
        }
    });
};

const within = (value: number, limit: number): number => Math.max(0, Math.min(limit - 1, value));
const pointOf = (event: PointerEvent): { x: number; y: number } => {
    return { x: within(event.clientX, view.clientWidth), y: within(event.clientY, view.clientHeight) };
};

surface.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || now.card !== undefined) {
        return;
    }

    surface.setPointerCapture(event.pointerId);
    now.from = pointOf(event);
    now.isKeyboard = false;
    cross.hidden = true;
});

surface.addEventListener("pointermove", (event) => {
    if (now.card !== undefined) {
        return;
    }

    const at = pointOf(event);

    now.isKeyboard = false;
    cross.hidden = true;

    if (now.from !== undefined && Math.hypot(at.x - now.from.x, at.y - now.from.y) > DRAG) {
        drawBox(at);

        return;
    }

    waiting.hover = at;
    send();
});

surface.addEventListener("pointerup", (event) => {
    const { from } = now;

    if (from === undefined) {
        return;
    }

    const at = pointOf(event);

    now.from = undefined;
    api.pick(Math.hypot(at.x - from.x, at.y - from.y) > DRAG ? boxBetween(from, at) : at);
});

surface.addEventListener("pointercancel", () => {
    now.from = undefined;
    showOutline();
});

surface.addEventListener(
    "wheel",
    (event) => {
        event.preventDefault();

        // Lines and pages come from some mice.
        const unit = [1, 16, view.clientHeight][event.deltaMode] ?? 1;

        waiting.wheel.x += event.deltaX * unit;
        waiting.wheel.y += event.deltaY * unit;
        send();
    },
    { passive: false },
);

surface.addEventListener("contextmenu", (event) => event.preventDefault());

const moveCross = (dx: number, dy: number): void => {
    const at = now.at ?? { x: Math.round(view.clientWidth / 2), y: Math.round(view.clientHeight / 2) };
    const next = now.at === undefined ? at : { x: within(at.x + dx, view.clientWidth), y: within(at.y + dy, view.clientHeight) };

    now.at = next;
    now.isKeyboard = true;
    cross.hidden = false;
    cross.style.left = `${String(next.x)}px`;
    cross.style.top = `${String(next.y)}px`;

    if (now.from === undefined) {
        waiting.hover = next;
        send();
    } else {
        drawBox(next);
    }
};

surface.addEventListener("keydown", (event) => {
    if (now.card !== undefined) {
        return;
    }

    const step = event.shiftKey ? LONG_STEP : STEP;
    const move = { ArrowDown: [0, step], ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step] }[event.key];

    if (move !== undefined) {
        event.preventDefault();
        moveCross(move[0] ?? 0, move[1] ?? 0);
    } else if (event.key === " ") {
        event.preventDefault();

        if (now.at === undefined) {
            moveCross(0, 0);
        }

        now.from = now.at;
        announce.textContent = "A box starts here. Move with the arrows, Enter takes it.";
        drawBox(now.at ?? { x: 0, y: 0 });
    } else if (event.key === "Enter" && now.at !== undefined) {
        event.preventDefault();

        const { at, from } = now;

        now.from = undefined;
        api.pick(from === undefined || (from.x === at.x && from.y === at.y) ? at : boxBetween(from, at));
    }
});

document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") {
        return;
    }

    event.preventDefault();

    if (now.card !== undefined) {
        api.cancel(now.card);
    } else if (now.from === undefined) {
        api.done();
    } else {
        now.from = undefined;
        showOutline();
    }
});

const draw = async (canvas: HTMLCanvasElement, { data, height, width }: PickerNote): Promise<void> => {
    const image = await createImageBitmap(new Blob([data as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }));

    Object.assign(canvas, { height, width });
    canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
    image.close();
};

/** Beside the place, never over it where there is room below or above. */
const placeCard = (beside: { height: number; width: number; x: number; y: number }): void => {
    const below = beside.y + beside.height + 8;
    const above = beside.y - card.offsetHeight - 8;
    const top = below + card.offsetHeight <= view.clientHeight ? below : above;

    card.style.left = `${String(Math.max(8, Math.min(beside.x, view.clientWidth - card.offsetWidth - 8)))}px`;
    card.style.top = `${String(Math.max(8, Math.min(top, view.clientHeight - card.offsetHeight - 8)))}px`;
};

const showCard = async (state: PickerState): Promise<void> => {
    const shown = state.card;

    if (shown?.id === now.card) {
        return;
    }

    now.card = shown?.id;
    card.hidden = shown === undefined;

    if (shown === undefined) {
        surface.focus();

        return;
    }

    now.outline = { box: shown.place, label: "" };
    place(outlineBox, shown.place);
    outlineBox.hidden = false;
    label.hidden = true;
    $("card-heading").textContent = `Note ${String(state.notes.length + 1)}`;
    $("card-words").replaceChildren(
        ...shown.words.map((words) => {
            const item = document.createElement("li");

            item.textContent = words;

            return item;
        }),
    );
    note.value = "";
    add.disabled = true;
    await draw($<HTMLCanvasElement>("card-picture"), shown);

    if (now.card === shown.id) {
        placeCard(shown.place);
        note.focus();
    }
};

const showNotes = (state: PickerState): void => {
    const list = $("notes");

    list.replaceChildren(
        ...state.notes.map((waitingNote, index) => {
            const item = document.createElement("li");
            const canvas = document.createElement("canvas");
            const words = document.createElement("span");
            const remove = document.createElement("button");

            canvas.setAttribute("aria-hidden", "true");
            words.textContent = `${String(index + 1)} ${waitingNote.note}`;
            words.title = waitingNote.note;
            remove.type = "button";
            remove.textContent = "×";
            remove.setAttribute("aria-label", `Remove note ${String(index + 1)}`);
            remove.addEventListener("click", () => {
                api.remove(waitingNote.id);
            });
            item.append(canvas, words, remove);
            draw(canvas, waitingNote);

            return item;
        }),
    );
    now.notes = state.notes.length;
    $("strip").hidden = state.notes.length === 0;
    handOver.disabled = state.isSending;
    handOver.textContent = `Put ${String(state.notes.length)} ${state.notes.length === 1 ? "note" : "notes"} in message`;
};

const update = async (): Promise<void> => {
    const state = await api.state();

    $("message").hidden = state.message === "";
    $("message").textContent = state.message;
    showNotes(state);
    await showCard(state);
};

note.addEventListener("input", () => {
    add.disabled = note.value.trim() === "";
});
note.addEventListener("keydown", (event) => {
    if (!(event.key === "Enter" && (event.ctrlKey || event.metaKey))) {
        return;
    }

    event.preventDefault();
    card.requestSubmit();
});
card.addEventListener("submit", (event) => {
    event.preventDefault();

    if (now.card !== undefined && note.value.trim() !== "") {
        api.save(now.card, note.value);
    }
});
$("cancel").addEventListener("click", () => {
    if (now.card !== undefined) {
        api.cancel(now.card);
    }
});
handOver.addEventListener("click", () => {
    api.handOver();
});

api.onChanged(() => {
    update();
});
api.onOutline((outline) => {
    if (now.card !== undefined || now.from !== undefined) {
        return;
    }

    now.outline = outline;
    showOutline();

    if (now.isKeyboard) {
        announce.textContent = outline?.label ?? "Nothing there";
    }
});

surface.focus();
// eslint-disable-next-line unicorn/prefer-top-level-await -- bundled as a classic script, which has none
update();
