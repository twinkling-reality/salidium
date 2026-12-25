/** Waits for `ms`, in steps of `stepMs`, so that a stop does not have to wait for the end of it. */
export async function rest(ms: number, stepMs: number, stopped: () => boolean): Promise<void> {
  for (let left = ms; left > 0 && !stopped(); left -= stepMs)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(left, stepMs)).unref?.();
    });
}

/** How long work in the background waits before it asks again whether the disk has room. */
export const FULL_DISK_POLL_MS = 30_000;
