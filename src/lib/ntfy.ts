/** Fire-and-forget ops alert via ntfy.sh (topic name or full URL). */
export async function sendNtfy(input: {
  title: string;
  message: string;
  priority?: number;
  tags?: string[];
  timeoutMs?: number;
}): Promise<{ ok: boolean; error?: string }> {
  const raw = String(process.env.NTFY_TOPIC || '').trim();
  if (!raw) return { ok: false, error: 'NTFY_TOPIC not set' };

  const url = /^https?:\/\//i.test(raw)
    ? raw
    : `https://ntfy.sh/${encodeURIComponent(raw)}`;
  const timeoutMs = Math.max(1_000, Number(input.timeoutMs) || 8_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        title: input.title,
        priority: String(input.priority ?? 4),
        ...(input.tags?.length ? { tags: input.tags.join(',') } : {}),
      },
      body: input.message,
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `ntfy HTTP ${response.status}` };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ok: false, error: `ntfy timed out after ${timeoutMs}ms` };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
