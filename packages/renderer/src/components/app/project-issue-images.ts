/** Null permits a direct retry. A rejection still requires user approval. */
export type IssueImageLoader = (url: string, issueNumber: number, signal?: AbortSignal) => Promise<string | null>;

const createDownloadQueue = (parallel: number) => {
  const waiting = new Set<() => void>();
  let active = 0;
  const runNext = () => {
    if (active >= parallel) return;
    const next = waiting.values().next().value;
    if (!next) return;
    waiting.delete(next);
    active += 1;
    next();
  };

  return (download: () => Promise<string | null>) => {
    let cancelQueued: () => boolean = () => false;
    const promise = new Promise<string | null>((resolve, reject) => {
      const start = () => {
        void download().then(resolve, reject).finally(() => {
          active -= 1;
          runNext();
        });
      };
      waiting.add(start);
      queueMicrotask(runNext);
      cancelQueued = () => {
        if (!waiting.delete(start)) return false;
        reject(new DOMException("Image no longer visible", "AbortError"));
        return true;
      };
    });
    return { promise, consumers: 0, cancelQueued };
  };
};

// An IPC call already sent keeps its slot until it settles, even when the user switches requests.
const sharedQueue = createDownloadQueue(4);

export const createIssueImageLoader = (
  fetchImage: IssueImageLoader,
  limits?: { parallel: number; remembered: number },
): IssueImageLoader => {
  const enqueue = limits ? createDownloadQueue(limits.parallel) : sharedQueue;
  const remembered = new Map<string, string>();
  const pending = new Map<string, ReturnType<typeof enqueue>>();

  return async (url, issueNumber, signal) => {
    signal?.throwIfAborted();
    const known = remembered.get(url);
    if (known !== undefined) {
      remembered.delete(url);
      remembered.set(url, known);
      return known;
    }

    let job = pending.get(url);
    if (!job) {
      job = enqueue(async () => {
        try {
          const result = await fetchImage(url, issueNumber);
          if (result !== null) {
            remembered.set(url, result);
            const oldest = remembered.keys().next().value;
            if (oldest !== undefined && remembered.size > (limits?.remembered ?? 48)) remembered.delete(oldest);
          }
          return result;
        } finally {
          pending.delete(url);
        }
      });
      pending.set(url, job);
    }

    job.consumers += 1;
    const leave = () => {
      job.consumers -= 1;
      if (job.consumers === 0 && job.cancelQueued()) pending.delete(url);
    };
    signal?.addEventListener("abort", leave, { once: true });
    try {
      return await job.promise;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  };
};
