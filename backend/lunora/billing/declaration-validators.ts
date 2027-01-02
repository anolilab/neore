import { v } from "lunorash/server";

/** `cancel`: at the next possible time. `terminate`: for an important reason (§ 314 BGB). `withdraw`: within 14 days of buying. */
export const vDeclarationKind = v.union(v.literal("cancel"), v.literal("terminate"), v.literal("withdraw"));
