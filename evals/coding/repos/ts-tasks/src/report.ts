import { formatTask } from "./format.ts";
import type { Task } from "./task.ts";

export const summary = (tasks: Task[]): string => {
  const done = tasks.filter((task) => task.done).length;
  return [`${done}/${tasks.length} done`, ...tasks.map(formatTask)].join("\n");
};
