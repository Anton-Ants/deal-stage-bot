// One Telegram message that shows the progress and at the end becomes the answer (SPEC §7).
import { errorFields, type Log, sleep } from './log.ts';
import type { Button, Telegram } from './telegram.ts';

export interface StatusOptions {
  telegram: Telegram;
  chat: number;
  log: Log;
  /** at most one edit in this time */
  gapMs: number;
  /** after a longer work the answer is a new message: Telegram does not notify about an edit */
  notifyAfterMs?: number;
  /** the message that was sent before a restart */
  id?: number | null;
  onSent: (id: number) => void;
}

const NOTIFY_AFTER_MS = 15_000;
const DONE = 'Готово, ответ ниже.';

export class Status {
  readonly #o: StatusOptions;
  #id: number | undefined;
  #wanted = '';
  #shown = '';
  #lastChange = 0;
  #running = false;
  #work: Promise<void> = Promise.resolve();
  #finished = false;
  #since = 0;

  constructor(options: StatusOptions) {
    this.#o = options;
    this.#id = options.id ?? undefined;
  }

  /** Never waits and never fails: the progress must not stop the work. Texts may be skipped. */
  show(text: string): void {
    this.#wanted = text;
    this.#since ||= Date.now();
    if (this.#finished || this.#running || text === this.#shown) return;
    this.#running = true;
    this.#work = this.#update();
  }

  async #update(): Promise<void> {
    const { telegram, chat, log, onSent } = this.#o;
    while (!this.#finished && this.#wanted !== this.#shown) {
      if (this.#id !== undefined) {
        await this.#gap();
        if (this.#finished || this.#wanted === this.#shown) continue;
      }
      const text = this.#wanted;
      this.#shown = text; // a failed edit is not repeated, the next text will come
      this.#lastChange = Date.now();
      try {
        if (this.#id === undefined) {
          this.#id = await telegram.send(chat, text);
          onSent(this.#id);
        } else await telegram.edit(chat, this.#id, text, { once: true });
      } catch (error) {
        log('status_error', errorFields(error));
      }
    }
    this.#running = false;
  }

  /** The status becomes the answer. If that is not possible, the answer is a new message. Returns its id. */
  async finish(html: string, buttons?: Button[][]): Promise<number> {
    const { telegram, chat, log } = this.#o;
    if (!this.#finished) {
      this.#finished = true;
      await this.#work;
      // The user has probably left the chat by now and must hear that the answer is ready.
      const long = this.#since > 0 && Date.now() - this.#since >= (this.#o.notifyAfterMs ?? NOTIFY_AFTER_MS);
      if (this.#id !== undefined) {
        await this.#gap();
        try {
          if (long) await telegram.edit(chat, this.#id, DONE, { once: true });
          else {
            await telegram.edit(chat, this.#id, html, { buttons });
            return this.#id;
          }
        } catch (error) {
          log('status_error', errorFields(error));
        }
      }
    }
    return telegram.send(chat, html, buttons);
  }

  async #gap(): Promise<void> {
    const wait = this.#lastChange + this.#o.gapMs - Date.now();
    if (wait > 0) await sleep(wait);
  }
}
