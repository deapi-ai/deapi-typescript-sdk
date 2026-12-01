import { JobTimeoutError } from './errors.js';
import type { HttpClient, RequestCallOptions } from './http.js';
import { pathSegment } from './paths.js';
import { JobStatus } from './types/enums.js';
import { parseJobResult, type JobResult } from './types/common.js';
import { sleep, unwrapData } from './utils.js';

export interface WaitOptions {
  /** First delay between polls, in ms. Default 1000. */
  pollInterval?: number;
  /** Give up (throw {@link JobTimeoutError}) after this many ms. Default 300 000 (5 min). */
  maxWait?: number;
  /** Multiplier applied to the interval after each poll. Default 1.5. */
  backoffFactor?: number;
  /** Upper bound on the interval, in ms. Default 10 000. */
  maxInterval?: number;
  /** Called with every polled status (e.g. to show progress). */
  onStatus?: (result: JobResult) => void;
  /** Abort waiting (the job keeps running on the server). */
  signal?: AbortSignal;
}

function timeoutError(requestId: string, maxWait: number): JobTimeoutError {
  return new JobTimeoutError(
    `Job ${requestId} did not complete within ${maxWait} ms. The job is still running on the server; ` +
      `resume waiting with client.jobs.get('${requestId}').wait() or check it once with ` +
      `client.jobs.status('${requestId}').`,
    { requestId },
  );
}

/**
 * A submitted job that can be polled for status.
 *
 * The request id goes into the status URL as one path segment, so only ids made of letters, digits,
 * `-` and `_` are accepted (the API's ids are UUIDs); anything else throws `Error`.
 */
export class Job {
  readonly requestId: string;
  private readonly http: HttpClient;
  private readonly statusUrl: string;

  constructor(requestId: string, http: HttpClient, statusUrl?: string) {
    this.requestId = pathSegment(requestId, 'requestId'); // one path segment: never another endpoint
    this.http = http;
    this.statusUrl = statusUrl ?? http.resolveEndpoint('request_status');
  }

  /** Poll once and return the current status. */
  async status(options: RequestCallOptions = {}): Promise<JobResult> {
    const url = `${this.statusUrl}/${this.requestId}`;
    const resp = await this.http.get(url, options);
    return parseJobResult(unwrapData(resp));
  }

  /**
   * Poll until `done` / `error` with exponential backoff and return the final result.
   * A failed job resolves (check `result.status === 'error'`); it does not throw.
   * Throws {@link JobTimeoutError} when `maxWait` is exceeded.
   */
  async wait(options: WaitOptions = {}): Promise<JobResult> {
    const { pollInterval = 1000, maxWait = 300_000, backoffFactor = 1.5, maxInterval = 10_000, onStatus, signal } =
      options;
    const deadline = Date.now() + maxWait;
    let interval = pollInterval;

    while (Date.now() < deadline) {
      const result = await this.status(signal ? { signal } : {});
      onStatus?.(result);
      if (result.status === JobStatus.DONE || result.status === JobStatus.ERROR) return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(interval, remaining), signal);
      interval = Math.min(interval * backoffFactor, maxInterval);
    }
    throw timeoutError(this.requestId, maxWait);
  }

  /** Whether the job is done. Makes an HTTP request each time. */
  async isDone(options: RequestCallOptions = {}): Promise<boolean> {
    return (await this.status(options)).status === JobStatus.DONE;
  }

  /** Whether the job errored. Makes an HTTP request each time. */
  async isError(options: RequestCallOptions = {}): Promise<boolean> {
    return (await this.status(options)).status === JobStatus.ERROR;
  }

  toString(): string {
    return `Job(requestId=${JSON.stringify(this.requestId)})`;
  }

  toJSON(): { request_id: string } {
    return { request_id: this.requestId };
  }
}

/** Resume or inspect jobs by `request_id` (e.g. after a {@link JobTimeoutError}). */
export class Jobs {
  constructor(private readonly http: HttpClient) {}

  /**
   * Return a {@link Job} handle for an already submitted job (no HTTP request). Throws `Error` for an
   * id with anything but letters, digits, `-` and `_`.
   */
  get(requestId: string): Job {
    return new Job(requestId, this.http, this.http.resolveEndpoint('request_status'));
  }

  /** Poll a job once and return its current status. */
  async status(requestId: string, options: RequestCallOptions = {}): Promise<JobResult> {
    return this.get(requestId).status(options);
  }
}

/** Build a {@link Job} from a job-creating response (`{ data: { request_id } }`). @internal */
export function jobFromResponse(http: HttpClient, resp: unknown): Job {
  const data = unwrapData<Record<string, unknown> | undefined>(resp);
  const requestId = data?.request_id;
  if (typeof requestId !== 'string' && typeof requestId !== 'number') {
    throw new TypeError('Invalid job submission response: missing data.request_id');
  }
  return new Job(String(requestId), http, http.resolveEndpoint('request_status'));
}
