import { GUID } from "./types/lib.js";
import { fetchUnreadCount } from "./api.js";

const MAX_AGE_MS = 30_000;

/** The unread count of one user: at most one request per 30 s, the calls in between get its answer. */
export class UnreadCount {
  #last: { count: number; at: number } | null = null;
  #request: Promise<number> | null = null;

  constructor(
    private userAlias: GUID,
    private clientKey: GUID
  ) {}

  public get(): Promise<number> {
    if (this.#last && performance.now() - this.#last.at < MAX_AGE_MS) {
      return Promise.resolve(this.#last.count);
    }

    if (!this.#request) {
      const request = this.load(() => this.#request === request);
      this.#request = request;
    }

    return this.#request;
  }

  /** The next get() asks the server, even if a request is already running. */
  public invalidate() {
    this.#last = null;
    this.#request = null;
  }

  private async load(isCurrent: () => boolean): Promise<number> {
    try {
      const count = await fetchUnreadCount(this.userAlias, this.clientKey);
      if (isCurrent()) {
        this.#last = { count, at: performance.now() };
      }
      return count;
    } finally {
      if (isCurrent()) {
        this.#request = null;
      }
    }
  }
}
