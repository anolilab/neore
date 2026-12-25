import type { Task } from "./task.ts";

export const sortByPriority = (tasks: Task[]): Task[] => [...tasks].sort((a, b) => a.priority - b.priority || a.id - b.id);
