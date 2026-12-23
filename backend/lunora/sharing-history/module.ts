import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "The sharing history: one small immutable row per share, unshare or access change of a chat, with ids and fixed fields only; erased with the account and after 12 months.",
    tables: ["sharingEvents"],
});
