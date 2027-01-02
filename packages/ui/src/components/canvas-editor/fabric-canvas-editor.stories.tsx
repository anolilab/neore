import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, mocked, userEvent, waitFor } from "storybook/test";

import { FabricCanvasEditor } from "./fabric-canvas-editor";

const DESIGN: Record<string, unknown> = {
    objects: [
        { fill: "#3b82f6", height: 120, left: 60, top: 60, type: "Rect", width: 200 },
        { fill: "#ef4444", left: 340, radius: 50, top: 80, type: "Circle" },
    ],
    version: "6.0.0",
};

const meta = {
    args: { height: 420, width: 640 },
    component: FabricCanvasEditor,
    title: "UI/Editors/Fabric canvas editor",
} satisfies Meta<typeof FabricCanvasEditor>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
    play: async ({ canvasElement }) => {
        await waitFor(() => expect(canvasElement.querySelector("canvas.upper-canvas")).not.toBeNull(), { timeout: 10_000 });
    },
};

export const WithDesign: Story = {
    args: { canvasJson: DESIGN },
    play: async ({ canvasElement }) => {
        await waitFor(() => expect(canvasElement.querySelector("canvas.upper-canvas")).not.toBeNull(), { timeout: 10_000 });
    },
};

export const DarkChrome: Story = {
    args: { canvasJson: DESIGN, darkMode: true },
};

export const ReadOnly: Story = {
    args: { canvasJson: DESIGN, readOnly: true },
};

export const CustomBackground: Story = {
    args: { backgroundColor: "#fef3c7", canvasJson: DESIGN },
};

interface Spot {
    x: number;
    y: number;
}

/** Fingers on `target`, each at its spot: the events a touch screen sends. */
const touchscreen = (target: HTMLElement) => {
    let down: Spot[] = [];
    const touch = ({ x, y }: Spot, identifier: number) => new Touch({ clientX: x, clientY: y, identifier, target });

    const send = async (type: "touchend" | "touchmove" | "touchstart", spots: Spot[], changed: Touch[]) => {
        down = spots;

        const touches = spots.map((spot, index) => touch(spot, index));
        const event = new TouchEvent(type, { bubbles: true, cancelable: true, changedTouches: changed, targetTouches: touches, touches });

        target.dispatchEvent(event);
        // The view follows the fingers once in a frame.
        await new Promise((resolve) => {
            requestAnimationFrame(resolve);
        });

        return event;
    };

    return {
        /** Lifts the finger that came last. */
        lift: async () => await send("touchend", down.slice(0, -1), [touch(down.at(-1) as Spot, down.length - 1)]),
        move: async (...spots: Spot[]) =>
            await send(
                "touchmove",
                spots,
                spots.map((spot, index) => touch(spot, index)),
            ),
        /** Puts one more finger down. */
        press: async (spot: Spot) => await send("touchstart", [...down, spot], [touch(spot, down.length)]),
    };
};

/** Two fingers move and pinch the design and leave its shapes alone; one finger drags a shape. */
export const TwoFingers: Story = {
    args: { canvasJson: DESIGN, onDirty: fn() },
    decorators: [
        (Story) => (
            <div className="h-[600px]">
                <Story />
            </div>
        ),
    ],
    globals: { viewport: { isRotated: false, value: "mobile" } },
    play: async ({ args, canvas, canvasElement }) => {
        await waitFor(() => expect(canvasElement.querySelector("canvas.upper-canvas")).not.toBeNull(), { timeout: 10_000 });

        const design = canvasElement.querySelector<HTMLElement>("canvas.upper-canvas") as HTMLElement;
        const view = canvas.getByRole("region", { name: "Design" });
        const zoom = () => design.getBoundingClientRect().width / 640;
        // Where a point of the design lies on the screen.
        const spotOf = (x: number, y: number): Spot => {
            const { left, top } = design.getBoundingClientRect();

            return { x: left + x * zoom(), y: top + y * zoom() };
        };
        const screen = touchscreen(design);

        // The whole design first, as wide as the page.
        await waitFor(() => expect(design.getBoundingClientRect().width).toBeLessThan(view.clientWidth));
        await waitFor(() => expect(args.onDirty).toHaveBeenCalled());

        // The first finger comes down on the blue shape and has dragged it before the second one is there.
        const fitted = zoom();
        const first = spotOf(160, 120);

        mocked(args.onDirty)?.mockClear();
        await screen.press(first);
        await screen.move({ x: first.x + 12, y: first.y });
        await screen.press({ x: first.x + 62, y: first.y });

        const middle = { x: first.x + 37, y: first.y };
        const under = { x: (middle.x - design.getBoundingClientRect().left) / fitted, y: (middle.y - design.getBoundingClientRect().top) / fitted };

        // Four times as far apart, and the browser does not zoom the page for it.
        const pinch = await screen.move({ x: middle.x - 100, y: middle.y }, { x: middle.x + 100, y: middle.y });

        await expect(pinch.defaultPrevented).toBe(true);
        await expect(zoom()).toBeCloseTo(fitted * 4, 1);
        await expect(spotOf(under.x, under.y).x).toBeCloseTo(middle.x, -0.5);

        // Both the same way: the design goes with them, at its size.
        const before = spotOf(under.x, under.y);

        await screen.move({ x: middle.x - 130, y: middle.y - 40 }, { x: middle.x + 70, y: middle.y - 40 });
        await expect(zoom()).toBeCloseTo(fitted * 4, 1);
        await expect(Math.abs(spotOf(under.x, under.y).x - (before.x - 30))).toBeLessThan(2);
        await expect(Math.abs(spotOf(under.x, under.y).y - (before.y - 40))).toBeLessThan(2);

        // The finger that stays longer does nothing more, and the shape is where it was and not selected.
        await screen.lift();
        await screen.move({ x: middle.x - 100, y: middle.y });
        await screen.lift();
        await expect(args.onDirty).not.toHaveBeenCalled();

        // One finger drags the shape, which is still under the same point of the design.
        const shape = spotOf(160, 120);

        await screen.press(shape);
        await screen.move({ x: shape.x + 10, y: shape.y + 10 });
        await screen.move({ x: shape.x + 20, y: shape.y + 20 });
        await expect(args.onDirty).not.toHaveBeenCalled();
        await screen.lift();
        await expect(args.onDirty).toHaveBeenCalledTimes(1);

        await userEvent.click(canvas.getByRole("button", { name: "Toggle property panel" }));

        const position = await canvas.findByRole<HTMLInputElement>("spinbutton", { name: "X position" });

        await expect(Math.abs(position.valueAsNumber - (60 + 20 / zoom()))).toBeLessThan(2);

        // With the pencil, a second finger leaves no line behind, and one finger draws.
        mocked(args.onDirty)?.mockClear();
        await userEvent.click(canvas.getByRole("button", { name: "Freehand Draw" }));

        const line = spotOf(300, 200);

        await screen.press(line);
        await screen.move({ x: line.x + 10, y: line.y });
        await screen.press({ x: line.x + 50, y: line.y });
        await screen.move({ x: line.x, y: line.y + 20 }, { x: line.x + 50, y: line.y + 20 });
        await screen.lift();
        await screen.lift();
        await expect(args.onDirty).not.toHaveBeenCalled();
        await screen.press(line);
        await screen.move({ x: line.x + 10, y: line.y });
        await screen.lift();
        await expect(args.onDirty).toHaveBeenCalledTimes(1);
    },
};
