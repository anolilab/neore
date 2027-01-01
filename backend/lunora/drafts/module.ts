import { defineModule } from "lunorash/server";

export default defineModule({
    description: "The text a person has typed and not sent, kept so that their other devices show it. Read by nobody and nothing but the person's own apps.",
    tables: ["composerDrafts"],
});
