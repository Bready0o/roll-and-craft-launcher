const params = new URLSearchParams(window.location.search);

export const demo = params.get("demo");

export async function loadLocal() {
  const qs = window.location.search || "";
  const res = await fetch(`/api/local${qs}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`local state unavailable (${res.status})`);
  return res.json();
}

export async function openLauncher() {
  const res = await fetch("/api/open-launcher", { method: "POST" });
  const body = await res.json().catch(() => ({ ok: false, reason: "unreadable response" }));
  return { ...body, status: res.status };
}

/** Persists one user setting (e.g. {memoryMb: 8192}) for this machine. */
export async function saveSetting(patch) {
  const res = await fetch("/api/setting", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  return res.json().catch(() => ({ ok: false, reason: "unreadable response" }));
}

/**
 * Runs a real sync and reports progress as it happens.
 *
 * The endpoint answers with newline-delimited JSON, not SSE, because the UI uses
 * `fetch` (EventSource cannot POST and cannot show a failure body). Each event is
 * `{type: "phase"|"log"|"done"|"error", ...}`.
 */
export async function syncNow(onEvent) {
  const res = await fetch("/api/sync", { method: "POST" });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? body.text ?? `sync unavailable (${res.status})`);
  }
  if (!res.body) throw new Error("sync stream unavailable");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let summary = null;
  let failure = null;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;

      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }

      if (event.type === "done") summary = event;
      if (event.type === "error") failure = new Error(event.text ?? "sync failed");
      onEvent?.(event);
    }
  }

  if (failure) throw failure;
  if (!summary) throw new Error("sync ended without a result");
  return summary;
}
