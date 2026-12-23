import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { MAX_LENGTH } from "../../lib/validators";

/**
 * What a charge took: the `count` units of `key`, from the fixed window starting at `windowStart`. A refund gives them back only while that
 * window is current. A media job carries it from `/chat/media` so a Stop before the provider's call can return them (`refundDailyUnits`).
 */
export const vChargeReceipt = v.object({ count: v.number(), key: v.string().max(MAX_LENGTH.short), windowStart: v.number() });

export type ChargeReceipt = Infer<typeof vChargeReceipt>;
