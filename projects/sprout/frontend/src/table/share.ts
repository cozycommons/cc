export async function shareText(data: { text: string; url?: string }, copied: string, failed: string): Promise<string> {
  try {
    if (navigator.share) {
      await navigator.share(data);
      return "";
    }
    await navigator.clipboard.writeText(data.url ?? data.text);
    return copied;
  } catch (error) {
    return error instanceof DOMException && error.name === "AbortError" ? "" : failed;
  }
}
