import { defineModule } from "lunorash/server";

export default defineModule({
    description: "Skills: authoring, the marketplace, ratings, invocation and the JIT tool loader.",
    tables: ["learnedSkills", "skillFiles", "skillHistory", "skillInvocations", "skillRatings", "skillStats", "skills", "userSkills"],
});
