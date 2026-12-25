import { formatTask } from "./format.ts";
import type { Task } from "./task.ts";

export const summary = (tasks: Task[]): string => {
  const open = tasks.filter((task) => !task.archived);
  const done = open.filter((task) => task.completed).length;
  return [`${done}/${open.length} done`, ...open.map(formatTask)].join("\n");
};
