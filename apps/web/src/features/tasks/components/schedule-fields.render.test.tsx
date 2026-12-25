import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import ScheduleFields from "./schedule-fields";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { number: String },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const WEEKDAYS_NOTE = /stops on Friday at midnight/u;

const Form = ({ start }: { start: string }) => {
    const [cron, setCron] = useState(start);

    return (
        <>
            <ScheduleFields cron={cron} onChange={setCron} />
            <output>{cron}</output>
        </>
    );
};

const cron = () => screen.getByRole("status").textContent;

describe("ScheduleFields", () => {
    it("adds and takes away days of the month, and always keeps one", async () => {
        const user = userEvent.setup();

        render(<Form start="0 9 1 * *" />);
        await user.click(screen.getByRole("button", { name: "Day 15" }));
        expect(cron()).toBe("0 9 1,15 * *");

        await user.click(screen.getByRole("button", { name: "Day 1" }));
        await user.click(screen.getByRole("button", { name: "Day 15" }));
        expect(cron()).toBe("0 9 15 * *");
        expect(screen.queryByText("A month that does not have a chosen day is skipped for that day.")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Day 31" }));
        expect(screen.getByText("A month that does not have a chosen day is skipped for that day.")).toBeTruthy();
    });

    it("sets the time and keeps it when the field is emptied", async () => {
        const user = userEvent.setup();

        render(<Form start="0 9 1 * *" />);

        const time = screen.getByLabelText("Time");

        await user.clear(time);
        expect(cron()).toBe("0 9 1 * *");
        await user.type(time, "17:45");
        expect(cron()).toBe("45 17 1 * *");
    });

    it("limits a window to weekdays, and shows nothing for another schedule", async () => {
        const { unmount } = render(<Form start="0 22-23,0-6 * * *" />);

        expect(screen.getByText("The window goes past midnight into the next day.")).toBeTruthy();
        await userEvent.setup().click(screen.getByRole("switch", { name: "Weekdays only" }));
        expect(cron()).toBe("0 22-23,0-6 * * 1-5");
        // One expression cannot shift the days with the window, so the form says what the days mean.
        expect(screen.getByText(WEEKDAYS_NOTE)).toBeTruthy();
        unmount();

        render(<Form start="0 9 * * 1" />);
        expect(screen.queryByRole("switch")).toBeNull();
        expect(screen.queryByRole("button")).toBeNull();
    });
});
