import { defineModule } from "lunorash/server";

export default defineModule({
    description: "Notes and decisions the members of an organization project share, with a level per member set by the project owner.",
    tables: ["projectNoteGrants", "projectNotes", "projectNoteState"],
});
