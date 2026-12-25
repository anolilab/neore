import type { Task } from "./task.ts";

export type SortKey = "due" | "id" | "title";

export const sortTasks = (tasks: Task[], by: SortKey): Task[] => {
  const copy = [...tasks];
  if (by === "id") return copy.sort((a, b) => a.id - b.id);
  if (by === "title") return copy.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || a.id - b.id);
  return copy.sort((a, b) => {
    if (a.due === b.due) return a.id - b.id;
    if (a.due === undefined) return 1;
    if (b.due === undefined) return -1;
    return a.due < b.due ? -1 : 1;
  });
};
