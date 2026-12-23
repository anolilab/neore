// @vitest-environment jsdom

/** Drawing on an attached image: an arrow and a text go over the picture, and the result comes back as a new PNG. */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0] };
        },
        plural: () => "",
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@neore/ui/components/color-picker", () => {
    return { ColorPicker: ({ children }: { children: unknown }) => children };
});

const { default: ComposerImageDrawDialog } = await import("./composer-image-draw-dialog");

const context = {
    arc: vi.fn(),
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    closePath: vi.fn(),
    drawImage: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    lineTo: vi.fn(),
    moveTo: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    stroke: vi.fn(),
    strokeText: vi.fn(),
};

const onClose = vi.fn();
const onDraw = vi.fn<(file: File) => void>();

/** The dialog on a 800×600 image that has finished loading. */
const open = () => {
    render(<ComposerImageDrawDialog file={new File(["jpeg"], "photo.jpg", { type: "image/jpeg" })} onClose={onClose} onDraw={onDraw} />);

    const image = screen.getByRole<HTMLImageElement>("img", { name: "photo.jpg" });

    Object.defineProperties(image, {
        naturalWidth: { value: 800 },
        naturalHeight: { value: 600 },
    });
    fireEvent.load(image);

    const canvas = screen.getByLabelText("Drawing area");

    canvas.getBoundingClientRect = () => ({ height: 600, left: 0, top: 0, width: 800 }) as DOMRect;
    canvas.setPointerCapture = () => undefined;

    return { canvas, image };
};

const type = (canvas: Element, value: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.change(screen.getByRole("textbox", { name: "Text to add, then press Enter" }), { target: { value } });
};

beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,cG5n");
    URL.createObjectURL = () => "blob:photo";
    URL.revokeObjectURL = () => undefined;
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe("drawing on an attached image", () => {
    it("puts an arrow and a text over the image and returns it as a PNG under the image's name", () => {
        const { canvas, image } = open();

        fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 200, clientY: 10, pointerId: 1 });
        fireEvent.pointerUp(canvas, { pointerId: 1 });
        type(canvas, "here");
        // Pressed with the text still in its box: it is kept.
        fireEvent.click(screen.getByRole("button", { name: "Use Drawing" }));

        expect(context.closePath).toHaveBeenCalled();
        expect(context.fillText).toHaveBeenCalledWith("here", 100, 100);
        expect(context.drawImage.mock.calls[0]?.[0]).toBe(image);
        expect(context.drawImage).toHaveBeenCalledTimes(2);
        expect(onDraw.mock.calls[0]?.[0]).toMatchObject({ name: "photo.png", type: "image/png" });
        expect(onClose).toHaveBeenCalled();
    });

    it("drops only the text on Escape, and leaves the dialog open", () => {
        const { canvas } = open();

        type(canvas, "no");
        fireEvent.keyDown(screen.getByRole("textbox", { name: "Text to add, then press Enter" }), { key: "Escape" });

        expect(screen.queryByRole("textbox", { name: "Text to add, then press Enter" })).toBeNull();
        expect(context.fillText).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });
});
