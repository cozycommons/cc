const libraryLabels = new Map<string, string>();

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isValidOfflineLabel(label: unknown): label is string {
  if (typeof label !== "string") return false;
  const trimmed = label.trim();
  if (
    !trimmed ||
    trimmed.length > 120 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("..") ||
    trimmed.includes("://") ||
    hasControlChar(trimmed)
  ) {
    return false;
  }
  return true;
}

export function registerOfflineLibrary(libraryId: string, label: string): void {
  if (!libraryId || !isValidOfflineLabel(label)) return;
  libraryLabels.set(libraryId, label.trim());
}

export function labelForOfflineLibrary(libraryId: string): string | undefined {
  return libraryLabels.get(libraryId);
}

export function clearOfflineLibraryRegistry(): void {
  libraryLabels.clear();
}
