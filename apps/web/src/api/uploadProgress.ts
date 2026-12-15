type ProgressCallback = (percent: number | null) => void;
type Transfer = {
  id: number;
  name: string;
  percent: number | null;
  current: number;
  count: number;
};

let nextId = 0;
let transfers: readonly Transfer[] = [];
const listeners = new Set<() => void>();

export function subscribeToUploads(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function currentUploads() {
  return transfers;
}

function publish(next: readonly Transfer[]) {
  transfers = next;
  listeners.forEach(listener => listener());
}

// One row per selection. A sequential batch advances the file number on each request.
export function beginUpload(files: readonly File[]) {
  const id = ++nextId;
  return {
    file(index: number, bundled = false): ProgressCallback {
      const name = files[index]?.name ?? "";
      const current = bundled ? 0 : index + 1;
      const entry = { id, name, current, count: files.length, percent: 0 };
      publish([...transfers.filter(item => item.id !== id), entry]);
      return percent => {
        const active = transfers.find(item => item.id === id);
        if (!active || active.current !== current || active.percent === percent) return;
        publish(transfers.map(item => item.id === id ? { ...item, percent } : item));
      };
    },
    finish() {
      publish(transfers.filter(item => item.id !== id));
    },
  };
}

// Fetch has no upload events. Use XHR for observed forms while retaining the clients'
// existing response parsing, authorization, preconditions and idempotency headers.
export async function uploadForm(
  url: string, headers: Headers, body: FormData, inline?: ProgressCallback, signal?: AbortSignal | null,
): Promise<Response> {
  if ((!inline && !listeners.size) || typeof XMLHttpRequest === "undefined") {
    return fetch(url, { method: "POST", headers, body, signal });
  }
  signal?.throwIfAborted();
  if (inline) return sendForm(url, headers, body, inline, signal);
  const files = [...body.values()].filter((value): value is File => typeof value !== "string");
  const transfer = beginUpload(files);
  try {
    return await sendForm(url, headers, body, transfer.file(0, files.length > 1), signal);
  } finally {
    transfer.finish();
  }
}

async function sendForm(
  url: string, headers: Headers, body: FormData, report: ProgressCallback, signal?: AbortSignal | null,
): Promise<Response> {
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  try {
    return await new Promise<Response>((resolve, reject) => {
      xhr.open("POST", url);
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
        report(lengthComputable && total > 0 ? Math.min(100, Math.floor(100 * loaded / total)) : null);
      };
      xhr.upload.onload = () => report(100);
      const fail = () => reject(new Error("Unable to upload media."));
      xhr.onerror = xhr.onabort = xhr.ontimeout = fail;
      xhr.onload = () => {
        if (!xhr.status) return fail();
        const etag = xhr.getResponseHeader("etag");
        resolve(new Response(xhr.responseText || null, {
          status: xhr.status, headers: etag ? { etag } : undefined,
        }));
      };
      signal?.addEventListener("abort", abort, { once: true });
      xhr.send(body);
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
