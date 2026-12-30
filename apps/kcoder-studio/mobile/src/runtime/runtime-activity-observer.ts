export interface ActivityConnection {
  close(): void;
  subscribeClose(listener: () => void): () => void;
}

/** One visible page owns one observer; retries never submit task mutations. */
export function createRuntimeActivityObserver(options: {
  connect(signal: AbortSignal): Promise<ActivityConnection>;
  changed(): void;
}) {
  let disposed = false;
  let awake = false;
  let controller: AbortController | undefined;
  let client: ActivityConnection | undefined;
  let stopClose: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const changed = () => {
    if (!awake || disposed || refresh !== undefined) return;
    refresh = setTimeout(() => {
      refresh = undefined;
      if (awake && !disposed) options.changed();
    }, 100);
  };
  const connect = async () => {
    if (!awake || disposed || controller || client) return;
    const pending = new AbortController();
    controller = pending;
    const reconnect = () => {
      if (controller !== pending || !awake || disposed) return;
      stopClose?.(); stopClose = undefined;
      client = undefined;
      controller = undefined;
      retry = setTimeout(() => { retry = undefined; void connect(); },
        [1000, 2000, 5000, 10000, 30000][Math.min(attempt++, 4)]);
    };
    try {
      const next = await options.connect(pending.signal);
      if (pending.signal.aborted || controller !== pending || !awake || disposed) { next.close(); return; }
      client = next;
      stopClose = next.subscribeClose(reconnect);
      attempt = 0;
      // Restored transport is only an invalidation; read the current authorized snapshot.
      changed();
    } catch { reconnect(); }
  };
  const sleep = () => {
    awake = false;
    clearTimeout(retry); retry = undefined;
    clearTimeout(refresh); refresh = undefined;
    stopClose?.(); stopClose = undefined;
    const previous = client;
    client = undefined;
    const pending = controller;
    controller = undefined;
    pending?.abort();
    previous?.close();
  };
  return {
    changed,
    wake() { if (!disposed && !awake) { awake = true; attempt = 0; void connect(); } },
    sleep,
    dispose() { disposed = true; sleep(); },
  };
}
