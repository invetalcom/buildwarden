type Discover = (signal: AbortSignal, found: (assetId: string, url: string) => void) => Promise<void>;

/** Share a scan across attachments without making one wait for another's collection. */
export class SignedImageLookup {
  private readonly urls = new Map<string, string>();
  private readonly waiting = new Set<() => void>();
  private readonly controller = new AbortController();
  private complete = false;

  constructor(discover: Discover) {
    const finish = () => {
      this.complete = true;
      for (const check of this.waiting) check();
    };
    void discover(this.controller.signal, (assetId, url) => {
      this.urls.set(assetId, url);
      for (const check of this.waiting) check();
    }).then(finish, finish);
  }

  /** A stopped scan can vouch for a hit, but never for a miss. */
  canAnswer(assetId: string, allowRecentMiss: boolean): boolean {
    return this.urls.has(assetId) || (!this.controller.signal.aborted && (!this.complete || allowRecentMiss));
  }

  waitFor(assetId: string, signal: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const check = () => {
        const url = this.urls.get(assetId);
        if (!url && !this.complete && !signal.aborted) return;
        signal.removeEventListener("abort", check);
        this.waiting.delete(check);
        resolve(url ?? null);
        // The last waiting image owns the remaining deadline. An earlier timeout
        // must not cancel a different image that still has time to finish.
        if (!this.complete && !this.waiting.size) this.controller.abort();
      };
      this.waiting.add(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  }
}
