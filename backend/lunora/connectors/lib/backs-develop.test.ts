import { describe, expect, it } from "vitest";

import { DEVELOP_DRIVER } from "../../source-control/develop-driver";
import { backsDevelop } from "./backs-develop";

describe(backsDevelop, () => {
    it("is true for the connector Develop reads its host through", () => {
        expect(backsDevelop(DEVELOP_DRIVER.view.connectorSlug)).toBe(true);
    });

    it("is false for another connector", () => {
        expect(backsDevelop("notion-not-develop")).toBe(false);
    });

    it("is true when the grant's definition row is missing, so its slug is unknown", () => {
        expect(backsDevelop(undefined)).toBe(true);
    });
});
