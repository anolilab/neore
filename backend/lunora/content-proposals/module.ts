import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "Suggested changes to shared skills and rule files: a queue of small headers and, apart from them, the suggested text, each suggestion bound to the revision it was written for.",
    tables: ["contentProposals", "contentProposalBodies"],
});
