export type TimeOfDay = "morning" | "day" | "evening" | "night";

export function timeOfDayOf(date: Date | number = new Date()): TimeOfDay {
  const raw = typeof date === "number" ? date : date.getHours();
  if (!Number.isFinite(raw)) return "day";
  const hour = ((Math.floor(raw) % 24) + 24) % 24;
  if (hour >= 5 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "day";
  if (hour >= 17 && hour < 20) return "evening";
  return "night";
}
