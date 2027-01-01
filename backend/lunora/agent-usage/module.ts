import { defineModule } from "lunorash/server";

export default defineModule({
    description: "What coding agents used on a person's own computers, also outside Neore: numbers per day, posted by the computers. Never charged for.",
    tables: ["agentUsageDaily"],
});
