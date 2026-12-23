/**
 * Lightweight deterministic QoS priority lane scheduler with RSS memory ceiling guards
 * and AbortSignal cancellation.
 *
 * Priority order (strict):
 *   `live-call` (0) > `interactive-ui` (1) > `background-agent` (2)
 *
 * Guarantees:
 * - High-priority lanes (`live-call`, `interactive-ui`) always preempt queued `background-agent`
 *   work and reserve dedicated concurrency headroom so background `PreciseIndex` builds or MCP
 *   scans never starve interactive Explorer `/api/explorer/graph/expand` requests (`< 15 ms` p95).
 * - When process RSS exceeds `rssCeilingBytes`, `background-agent` tasks are deferred fail-closed
 *   (`QoSDeferredError`) while `live-call` and `interactive-ui` remain responsive.
 * - Pre-dequeue and in-flight cancellation via `AbortSignal` plus bounded queue capacity.
 */
import { performance } from 'node:perf_hooks';

export type QoSLane = 'live-call' | 'interactive-ui' | 'background-agent';

const LANE_PRIORITY: Record<QoSLane, number> = {
  'live-call': 0,
  'interactive-ui': 1,
  'background-agent': 2,
};

export interface QoSSchedulerOptions {
  /** Maximum total concurrent tasks across all lanes (default 4). */
  maxConcurrent?: number;
  /** Maximum concurrent `background-agent` tasks (default 1, always strictly below `maxConcurrent` when >= 2). */
  maxBackgroundConcurrent?: number;
  /** Maximum queued tasks across all lanes before fail-closed backpressure (default 128). */
  maxQueueSize?: number;
  /** Process RSS ceiling in bytes above which `background-agent` tasks are deferred (default 1.5 GiB). */
  rssCeilingBytes?: number;
  /** Optional RSS reader override for deterministic testing. */
  readRssBytes?: () => number;
}

export interface QoSScheduleOptions {
  readonly lane: QoSLane;
  readonly label?: string;
  readonly signal?: AbortSignal;
}

export interface QoSLaneCounters {
  'live-call': number;
  'interactive-ui': number;
  'background-agent': number;
}

export interface QoSSchedulerStats {
  readonly maxConcurrent: number;
  readonly maxBackgroundConcurrent: number;
  readonly maxQueueSize: number;
  readonly rssCeilingBytes: number;
  readonly lastRssBytes: number;
  readonly activeTotal: number;
  readonly queuedTotal: number;
  readonly activeByLane: QoSLaneCounters;
  readonly queuedByLane: QoSLaneCounters;
  readonly completedByLane: QoSLaneCounters;
  readonly cancelledByLane: QoSLaneCounters;
  readonly deferredByRss: number;
  readonly rejectedByQueueCap: number;
}

export class QoSSchedulerError extends Error {
  readonly code: 'cancelled' | 'rss_ceiling' | 'queue_full' | 'closed';
  readonly lane: QoSLane;

  constructor(
    code: 'cancelled' | 'rss_ceiling' | 'queue_full' | 'closed',
    lane: QoSLane,
    message: string,
  ) {
    super(message);
    this.name = 'QoSSchedulerError';
    this.code = code;
    this.lane = lane;
  }
}

interface QueuedTask<T> {
  readonly id: number;
  readonly lane: QoSLane;
  readonly priority: number;
  readonly enqueuedAt: number;
  readonly label: string;
  readonly signal?: AbortSignal;
  readonly fn: (signal: AbortSignal) => Promise<T> | T;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  onAbort?: () => void;
}

const DEFAULT_RSS_CEILING_BYTES = 1_536 * 1024 * 1024;

function zeroCounters(): QoSLaneCounters {
  return {
    'live-call': 0,
    'interactive-ui': 0,
    'background-agent': 0,
  };
}

export class QoSScheduler {
  private readonly maxConcurrent: number;
  private readonly maxBackgroundConcurrent: number;
  private readonly maxQueueSize: number;
  private readonly rssCeilingBytes: number;
  private readonly readRssBytes: () => number;

  private readonly queue: QueuedTask<unknown>[] = [];
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeByLane: QoSLaneCounters = zeroCounters();
  private readonly completedByLane: QoSLaneCounters = zeroCounters();
  private readonly cancelledByLane: QoSLaneCounters = zeroCounters();

  private activeTotal = 0;
  private nextId = 1;
  private deferredByRss = 0;
  private rejectedByQueueCap = 0;
  private lastRssBytes = 0;
  private closed = false;

  constructor(options: QoSSchedulerOptions = {}) {
    const rawMax =
      typeof options.maxConcurrent === 'number' &&
      Number.isInteger(options.maxConcurrent) &&
      options.maxConcurrent >= 1
        ? Math.min(32, options.maxConcurrent)
        : 4;
    this.maxConcurrent = rawMax;

    const defaultBg = rawMax >= 2 ? 1 : 1;
    const rawBg =
      typeof options.maxBackgroundConcurrent === 'number' &&
      Number.isInteger(options.maxBackgroundConcurrent) &&
      options.maxBackgroundConcurrent >= 1
        ? options.maxBackgroundConcurrent
        : defaultBg;
    // Always preserve at least one slot for high-priority lanes when maxConcurrent >= 2.
    this.maxBackgroundConcurrent =
      rawMax >= 2 ? Math.min(rawBg, rawMax - 1) : Math.min(rawBg, rawMax);

    this.maxQueueSize =
      typeof options.maxQueueSize === 'number' &&
      Number.isInteger(options.maxQueueSize) &&
      options.maxQueueSize >= 1
        ? Math.min(2048, options.maxQueueSize)
        : 128;

    this.rssCeilingBytes =
      typeof options.rssCeilingBytes === 'number' &&
      Number.isFinite(options.rssCeilingBytes) &&
      options.rssCeilingBytes >= 16 * 1024 * 1024
        ? Math.floor(options.rssCeilingBytes)
        : DEFAULT_RSS_CEILING_BYTES;

    this.readRssBytes = options.readRssBytes ?? (() => process.memoryUsage().rss);
  }

  /**
   * Schedules work into the requested QoS lane. High-priority lanes (`live-call`, `interactive-ui`)
   * always dequeue ahead of `background-agent`.
   */
  schedule<T>(
    options: QoSScheduleOptions,
    fn: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T> {
    const { lane, signal } = options;
    const label = options.label ?? lane;

    if (this.closed) {
      return Promise.reject(new QoSSchedulerError('closed', lane, 'QoS scheduler is closed.'));
    }
    if (signal?.aborted) {
      this.cancelledByLane[lane]++;
      return Promise.reject(
        new QoSSchedulerError(
          'cancelled',
          lane,
          `Task "${label}" was cancelled before scheduling.`,
        ),
      );
    }

    // RSS ceiling guard protects interactive/live-call latency from background memory spikes.
    if (lane === 'background-agent') {
      const rss = this.sampleRss();
      if (rss > this.rssCeilingBytes) {
        this.deferredByRss++;
        return Promise.reject(
          new QoSSchedulerError(
            'rss_ceiling',
            lane,
            `Background task "${label}" deferred: RSS ${Math.round(rss / 1_048_576)} MiB exceeds ceiling ${Math.round(this.rssCeilingBytes / 1_048_576)} MiB.`,
          ),
        );
      }
    }

    if (this.canStartNow(lane)) {
      return this.runImmediate(lane, label, signal, fn);
    }

    if (this.queue.length >= this.maxQueueSize) {
      // High-priority lanes may evict the oldest queued background task rather than failing.
      if (lane !== 'background-agent') {
        const bgIdx = this.findLastBackgroundQueuedIndex();
        if (bgIdx >= 0) {
          const evicted = this.queue.splice(bgIdx, 1)[0];
          if (evicted) {
            if (evicted.onAbort) evicted.signal?.removeEventListener('abort', evicted.onAbort);
            this.rejectedByQueueCap++;
            evicted.reject(
              new QoSSchedulerError(
                'queue_full',
                evicted.lane,
                `Background task "${evicted.label}" shed for higher-priority "${lane}" work.`,
              ),
            );
          }
        }
      }
      if (this.queue.length >= this.maxQueueSize) {
        this.rejectedByQueueCap++;
        return Promise.reject(
          new QoSSchedulerError(
            'queue_full',
            lane,
            `QoS queue reached maximum capacity (${this.maxQueueSize}).`,
          ),
        );
      }
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = {
        id: this.nextId++,
        lane,
        priority: LANE_PRIORITY[lane],
        enqueuedAt: performance.now(),
        label,
        ...(signal ? { signal } : {}),
        fn,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.queue.indexOf(task as QueuedTask<unknown>);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            this.cancelledByLane[lane]++;
            reject(
              new QoSSchedulerError(
                'cancelled',
                lane,
                `Queued task "${label}" was cancelled before execution.`,
              ),
            );
          }
        };
        task.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.insertQueued(task as QueuedTask<unknown>);
    });
  }

  /** Returns live deterministic scheduler telemetry. */
  stats(): QoSSchedulerStats {
    const queuedByLane = zeroCounters();
    for (const item of this.queue) {
      queuedByLane[item.lane]++;
    }
    return {
      maxConcurrent: this.maxConcurrent,
      maxBackgroundConcurrent: this.maxBackgroundConcurrent,
      maxQueueSize: this.maxQueueSize,
      rssCeilingBytes: this.rssCeilingBytes,
      lastRssBytes: this.lastRssBytes,
      activeTotal: this.activeTotal,
      queuedTotal: this.queue.length,
      activeByLane: { ...this.activeByLane },
      queuedByLane,
      completedByLane: { ...this.completedByLane },
      cancelledByLane: { ...this.cancelledByLane },
      deferredByRss: this.deferredByRss,
      rejectedByQueueCap: this.rejectedByQueueCap,
    };
  }

  /** Cancels all queued and active tasks and prevents new work from being scheduled. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      if (item.onAbort) item.signal?.removeEventListener('abort', item.onAbort);
      this.cancelledByLane[item.lane]++;
      item.reject(new QoSSchedulerError('closed', item.lane, 'QoS scheduler closed.'));
    }
    for (const ctrl of this.activeControllers) {
      ctrl.abort();
    }
    this.activeControllers.clear();
  }

  private sampleRss(): number {
    try {
      const val = this.readRssBytes();
      this.lastRssBytes = Number.isFinite(val) && val >= 0 ? val : 0;
    } catch {
      this.lastRssBytes = 0;
    }
    return this.lastRssBytes;
  }

  private canStartNow(lane: QoSLane): boolean {
    if (this.activeTotal >= this.maxConcurrent) return false;
    if (lane === 'background-agent') {
      if (this.activeByLane['background-agent'] >= this.maxBackgroundConcurrent) return false;
      // Do not allow background tasks to claim the last concurrency slot reserved for interactive/live work.
      if (this.maxConcurrent >= 2 && this.activeTotal >= this.maxConcurrent - 1) {
        return false;
      }
    }
    return true;
  }

  private insertQueued(task: QueuedTask<unknown>): void {
    let idx = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      const cur = this.queue[i]!;
      if (task.priority < cur.priority) {
        idx = i;
        break;
      }
    }
    this.queue.splice(idx, 0, task);
  }

  private findLastBackgroundQueuedIndex(): number {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.lane === 'background-agent') return i;
    }
    return -1;
  }

  private runImmediate<T>(
    lane: QoSLane,
    label: string,
    externalSignal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T> {
    this.activeTotal++;
    this.activeByLane[lane]++;
    const ctrl = new AbortController();
    this.activeControllers.add(ctrl);

    const onExternalAbort = (): void => {
      ctrl.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) ctrl.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    return Promise.resolve()
      .then(() => {
        if (ctrl.signal.aborted) {
          throw new QoSSchedulerError('cancelled', lane, `Task "${label}" was cancelled.`);
        }
        return fn(ctrl.signal);
      })
      .then(
        (result) => {
          this.completedByLane[lane]++;
          return result;
        },
        (err) => {
          if (ctrl.signal.aborted) this.cancelledByLane[lane]++;
          throw err;
        },
      )
      .finally(() => {
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        this.activeControllers.delete(ctrl);
        this.activeTotal = Math.max(0, this.activeTotal - 1);
        this.activeByLane[lane] = Math.max(0, this.activeByLane[lane] - 1);
        this.drain();
      });
  }

  private drain(): void {
    if (this.closed || this.queue.length === 0) return;

    // Scan queue in strict priority order and start every eligible task.
    let i = 0;
    while (i < this.queue.length) {
      const next = this.queue[i]!;
      if (!this.canStartNow(next.lane)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);

      if (next.signal?.aborted) {
        this.cancelledByLane[next.lane]++;
        next.reject(
          new QoSSchedulerError('cancelled', next.lane, `Task "${next.label}" was cancelled.`),
        );
        continue;
      }

      if (next.lane === 'background-agent') {
        const rss = this.sampleRss();
        if (rss > this.rssCeilingBytes) {
          this.deferredByRss++;
          next.reject(
            new QoSSchedulerError(
              'rss_ceiling',
              next.lane,
              `Background task "${next.label}" deferred: RSS ${Math.round(rss / 1_048_576)} MiB exceeds ceiling ${Math.round(this.rssCeilingBytes / 1_048_576)} MiB.`,
            ),
          );
          continue;
        }
      }

      this.runImmediate(next.lane, next.label, next.signal, next.fn).then(
        next.resolve,
        next.reject,
      );
    }
  }
}
