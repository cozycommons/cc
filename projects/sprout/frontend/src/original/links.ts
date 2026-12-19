export const nextRoot = "#";

export function shortCourse(title: string) {
  return /kickstarter/i.test(title) ? "Kickstarter" : (title.split(" - ").at(-1) ?? title);
}
