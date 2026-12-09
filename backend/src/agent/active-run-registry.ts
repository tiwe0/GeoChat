type ActiveRunEntry = {
  controller: AbortController;
  cleanup: () => void;
};

export class ActiveRunRegistry {
  readonly #entries = new Map<string, ActiveRunEntry>();

  register(runId: string, parentSignal?: AbortSignal): AbortController {
    const existing = this.#entries.get(runId);
    if (existing) {
      existing.cleanup();
      this.#entries.delete(runId);
    }

    const controller = new AbortController();
    let cleanup = () => {};

    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        const onParentAbort = () => {
          controller.abort(parentSignal.reason);
        };
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
        cleanup = () => {
          parentSignal.removeEventListener("abort", onParentAbort);
        };
      }
    }

    this.#entries.set(runId, { controller, cleanup });
    return controller;
  }

  abort(runId: string, reason?: unknown): boolean {
    const entry = this.#entries.get(runId);
    if (!entry) return false;
    entry.cleanup();
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason);
    }
    return true;
  }

  unregister(runId: string, controller: AbortController): void {
    const entry = this.#entries.get(runId);
    if (!entry || entry.controller !== controller) return;
    entry.cleanup();
    this.#entries.delete(runId);
  }

  has(runId: string): boolean {
    return this.#entries.has(runId);
  }

  abortAll(reason?: unknown): void {
    for (const [runId, entry] of this.#entries) {
      entry.cleanup();
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
      this.#entries.delete(runId);
    }
  }
}

export function createActiveRunRegistry() {
  return new ActiveRunRegistry();
}
