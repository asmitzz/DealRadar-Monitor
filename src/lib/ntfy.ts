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

  // JSON publish supports UTF-8 titles (⚡ etc). Header-based publish is Latin-1 only
  // and throws ByteString errors on emoji.
  const { publishUrl, topic } = resolveNtfyPublishTarget(raw);
  if (!topic) return { ok: false, error: 'NTFY_TOPIC has no topic name' };

  const timeoutMs = Math.max(1_000, Number(input.timeoutMs) || 8_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(publishUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        topic,
        title: input.title,
        message: input.message,
        priority: input.priority ?? 4,
        ...(input.tags?.length ? { tags: input.tags } : {}),
      }),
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

function resolveNtfyPublishTarget(raw: string): { publishUrl: string; topic: string | null } {
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const topic = url.pathname.replace(/^\/+/, '').split('/')[0]?.trim() || null;
      return { publishUrl: url.origin, topic };
    } catch {
      return { publishUrl: 'https://ntfy.sh', topic: null };
    }
  }
  return { publishUrl: 'https://ntfy.sh', topic: raw };
}
