const PRIORITY = /^![1-5]$/;

/** "fix !2 bug #ops" -> the title, the tags and the priority. */
export const parseTask = (line: string): { title: string; tags: string[]; priority: number } => {
  const words = line.split(" ");
  const tags = words.filter((word) => word.startsWith("#")).map((word) => word.slice(1));
  const marker = words.find((word) => PRIORITY.test(word));
  const priority = marker === undefined ? 3 : Number(marker.slice(1));
  const title = words.filter((word) => !word.startsWith("#") && !PRIORITY.test(word)).join(" ");
  return { title, tags, priority };
};
