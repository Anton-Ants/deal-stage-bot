// The queue of Bitrix24 commands. The request limit is shared with another app on the same server, so be slow.
import { errorFields, type Log, sleep as realSleep } from './log.ts';

const BATCH_SIZE = 20;
const REQUEST_GAP_MS = 2000;
const TIMEOUT_MS = 60_000;
const JOB_MS = 180_000;
/** Pauses after QUERY_LIMIT_EXCEEDED, a 5xx or a network error; then give up. */
const PAUSES_MS = [10_000, 20_000, 40_000];
const RETRY_CODES = ['QUERY_LIMIT_EXCEEDED', 'INTERNAL_SERVER_ERROR'];
const TIMEOUT = 'TIMEOUT';

/**
 * Everything that may be sent to Bitrix24, whoever asks. The only write is the stage of one deal (SPEC §8):
 * no other method and no other field passes.
 */
const READ =
  /^(?:crm\.status\.list|crm\.deal\.fields|crm\.deal\.list|crm\.contact\.list|crm\.duplicate\.findbycomm)\?/;
const WRITE = /^crm\.deal\.update\?id=\d+&fields%5BSTAGE_ID%5D=\w+$/;
const TOO_SLOW = 'TOO_SLOW';

/** The webhook is deleted or has lost its rights. */
const DENIED_CODE =
  /^(?:HTTP_40[13]|INVALID_CREDENTIALS|NO_AUTH_FOUND|INVALID_TOKEN|EXPIRED_TOKEN|AUTHORIZATION_ERROR|USER_ACCESS_ERROR|INSUFFICIENT_SCOPE|ACCESS_DENIED)$/i;

export class BitrixError extends Error {
  override name = 'BitrixError';
  readonly code: string;
  /** Bitrix24 does not accept the webhook */
  readonly denied: boolean;
  constructor(code: string, denied = DENIED_CODE.test(code)) {
    super(code);
    this.code = code;
    this.denied = denied;
  }
  /** the work for one message took too long */
  get tooSlow(): boolean {
    return this.code === TOO_SLOW;
  }
}

export interface BitrixOptions {
  webhook: string;
  log: Log;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** how long the work for one message may take */
  jobMs?: number;
  /** the owner's switch `MOVES_ENABLED`: without it no write leaves the bot */
  writes?: boolean;
}

/** All commands of one message. When it is over, nothing more is sent for it. */
export interface Job {
  over: boolean;
}

export interface Answer {
  result: unknown;
  total: number;
}
interface Call {
  command: string;
  /** a write is sent once: it is never repeated and never sent again in a half of its batch */
  write: boolean;
  job: Job | undefined;
  resolve: (a: Answer) => void;
  reject: (e: Error) => void;
}

// PHP returns a list for keys 0..n and an object when some keys are missing. Indexing works for both.
interface BatchResult {
  result?: Record<number, unknown>;
  result_error?: Record<number, string | { error?: string }>;
  result_total?: Record<number, number>;
}

export class BatchQueue {
  readonly #options: Required<BitrixOptions>;
  #queue: Call[] = [];
  #running = false;
  #lastRequest = 0;

  constructor(options: BitrixOptions) {
    this.#options = { fetch, sleep: realSleep, jobMs: JOB_MS, writes: false, ...options };
  }

  /** Runs the work for one message. When it fails or takes too long, its waiting commands are dropped. */
  async job<T>(work: (job: Job) => Promise<T>): Promise<T> {
    const job: Job = { over: false };
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BitrixError(TOO_SLOW)), this.#options.jobMs);
    });
    try {
      return await Promise.race([work(job), limit]);
    } finally {
      clearTimeout(timer);
      this.#drop(job);
    }
  }

  #drop(job: Job): void {
    job.over = true;
    this.#queue = this.#queue.filter((c) => c.job !== job);
  }

  /** Commands given at the same time travel together in one `batch` request. */
  call(command: string, job?: Job): Promise<Answer> {
    const write = WRITE.test(command);
    if (!write && !READ.test(command)) return Promise.reject(new BitrixError('METHOD_NOT_ALLOWED'));
    if (write && !this.#options.writes) return Promise.reject(new BitrixError('WRITES_DISABLED'));
    return new Promise((resolve, reject) => {
      // Nobody waits for the answer of a job that is over: the promise stays open and is forgotten.
      if (job?.over) return;
      this.#queue.push({ command, write, job, resolve, reject });
      if (!this.#running) {
        this.#running = true;
        setImmediate(() => this.#drain());
      }
    });
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0) {
      // A batch never mixes two messages, so a failure of one does not touch the other.
      // Writes travel apart from reads: their batch is never sent again.
      const first = this.#queue[0];
      const calls = this.#queue
        .filter((c) => c.job === first?.job && c.write === first?.write)
        .slice(0, BATCH_SIZE);
      this.#queue = this.#queue.filter((c) => !calls.includes(c));
      await this.#send(calls);
    }
    this.#running = false;
  }

  #fail(calls: Call[], error: BitrixError): void {
    for (const call of calls) {
      call.reject(error);
      if (call.job) this.#drop(call.job);
    }
  }

  async #send(calls: Call[], isHalf = false): Promise<void> {
    const { log, sleep } = this.#options;
    const once = calls[0]?.write === true;
    let left = calls;
    for (let tries = 0; ; tries++) {
      const wait = this.#lastRequest + REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      left = left.filter((c) => !c.job?.over);
      if (left.length === 0) return;
      const started = Date.now();
      this.#lastRequest = started;
      let reason = 'UNAVAILABLE';
      try {
        const body = await this.#post(left.map((c) => c.command));
        const sent = left;
        left = [];
        sent.forEach((call, i) => {
          const error = body.result_error?.[i];
          const code = typeof error === 'string' ? error : error?.error;
          if (code && RETRY_CODES.includes(code) && !once) {
            left.push(call);
            reason = code;
          } else if (error)
            this.#fail([call], new BitrixError(code || 'NO_CODE')); // an error may have an empty code
          else call.resolve({ result: body.result?.[i], total: Number(body.result_total?.[i] ?? 0) });
        });
        log('bitrix', { commands: sent.length, retry: left.length, ms: Date.now() - started });
        if (left.length === 0) return;
      } catch (error) {
        log('bitrix_error', { commands: left.length, ms: Date.now() - started, ...errorFields(error) });
        // Nobody knows if Bitrix24 has done the writes: the caller reads the deals and sees.
        if (once) {
          const known = error instanceof BitrixError ? error : null;
          return this.#fail(left, known ?? new BitrixError(isTimeout(error) ? TIMEOUT : reason));
        }
        if (isTimeout(error)) {
          // Bitrix24 goes on with the old batch, so the same one must not be sent again.
          if (isHalf || left.length < 2) return this.#fail(left, new BitrixError(TIMEOUT));
          const middle = Math.ceil(left.length / 2);
          await this.#send(left.slice(0, middle), true);
          return this.#send(left.slice(middle), true);
        }
        if (error instanceof BitrixError) {
          if (!RETRY_CODES.includes(error.code)) return this.#fail(left, error);
          reason = error.code;
        }
      }
      const pause = PAUSES_MS[tries];
      if (pause === undefined) return this.#fail(left, new BitrixError(reason));
      await sleep(pause);
    }
  }

  async #post(commands: string[]): Promise<BatchResult> {
    const response = await this.#options.fetch(`${this.#options.webhook}batch.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ halt: 0, cmd: commands }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    const { status } = response;
    if (status === 504) throw new BitrixError(TIMEOUT); // the gateway did not wait for the answer
    const denied = status === 401 || status === 403;
    const busy = status >= 500 || status === 429;
    // A refusal may come as an HTML page.
    const body = (denied || busy ? parseOrEmpty(text) : JSON.parse(text)) as {
      result?: BatchResult;
      error?: string;
    };
    if (busy && body.error !== 'OPERATION_TIME_LIMIT') {
      const limited = status === 429 || body.error === 'QUERY_LIMIT_EXCEEDED';
      throw new BitrixError(limited ? 'QUERY_LIMIT_EXCEEDED' : 'INTERNAL_SERVER_ERROR');
    }
    if (!response.ok || body.error || !body.result) {
      const code = body.error ?? `HTTP_${status}`;
      throw denied ? new BitrixError(code, true) : new BitrixError(code);
    }
    return body.result;
  }
}

const isTimeout = (error: unknown): boolean =>
  error instanceof BitrixError ? error.code === TIMEOUT : (error as Error)?.name === 'TimeoutError';

function parseOrEmpty(text: string): unknown {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}
