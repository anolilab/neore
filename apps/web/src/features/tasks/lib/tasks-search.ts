/** The task whose details `/tasks` shows, in its address: what a notice of a run links to. */
export interface TasksSearch {
    task?: string;
}

export const validateTasksSearch = ({ task }: { task?: unknown }): TasksSearch => (typeof task === "string" && task !== "" ? { task } : {});
