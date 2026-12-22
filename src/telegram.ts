// The few Bot API methods the bot needs. Everything goes through the SOCKS5 proxy, DNS included.
import { Socks5ProxyAgent, fetch as undiciFetch } from 'undici';
import { errorFields, type Log, sleep as realSleep } from './log.ts';

const API = 'https://api.telegram.org';
const POLL_SECONDS = 50;
const MAX_PAUSE_MS = 60_000;
const ONCE_TIMEOUT_MS = 10_000;

export interface TgMessage {
  message_id: number;
  date: number;
  from?: { id: number; first_name?: string };
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  /** set by Telegram on a forwarded message; `forward_date` is the older mark */
  forward_origin?: unknown;
  forward_date?: number;
  document?: { file_id: string; file_name?: string; file_size?: number };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: {
    id: string;
    from: { id: number; first_name?: string };
    data?: string;
    message?: TgMessage;
  };
}

export type Button = { text: string; callback_data: string };

export interface EditOptions {
  buttons?: Button[][];
  /** one try only, for a text that will soon be replaced */
  once?: boolean;
}

export interface Telegram {
  /** Returns the id of the new message. */
  send(chatId: number, html: string, buttons?: Button[][]): Promise<number>;
  edit(chatId: number, messageId: number, html: string, options?: EditOptions): Promise<void>;
  answer(callbackId: string, text?: string): Promise<void>;
  download(fileId: string): Promise<Uint8Array>;
}

export class TelegramError extends Error {
  override name = 'TelegramError';
  readonly code: number;
  constructor(code: number) {
    super(`Telegram ${code}`);
    this.code = code;
  }
}

/** The part of fetch that is used: tests pass a fake, the bot passes undici with the proxy. */
export type HttpFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export function proxyFetch(proxyUrl: string): HttpFetch {
  const dispatcher = new Socks5ProxyAgent(proxyUrl);
  return (url, init) => undiciFetch(url, { ...init, dispatcher });
}

export interface TelegramOptions {
  token: string;
  log: Log;
  fetch: HttpFetch;
  sleep?: (ms: number) => Promise<void>;
}

export class TelegramClient implements Telegram {
  readonly #options: Required<TelegramOptions>;

  constructor(options: TelegramOptions) {
    this.#options = { sleep: realSleep, ...options };
  }

  async #get(
    url: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<{ status: number; bytes: Uint8Array }> {
    const response = await this.#options.fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  /** Waits with growing pauses while Telegram or the proxy is down. Throws only when the request is wrong. */
  async #call<T>(
    method: string,
    params: unknown,
    { stop, once = false }: { stop?: AbortSignal; once?: boolean } = {},
  ): Promise<T> {
    const { log, sleep, token } = this.#options;
    let pause = 1000;
    while (true) {
      stop?.throwIfAborted();
      let wait = pause;
      try {
        const timeout = AbortSignal.timeout(once ? ONCE_TIMEOUT_MS : (POLL_SECONDS + 15) * 1000);
        const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
        const { status, bytes } = await this.#get(`${API}/bot${token}/${method}`, params, signal);
        // An edit whose first answer was lost: the text is already there.
        if (status === 400 && Buffer.from(bytes).includes('message is not modified')) return undefined as T;
        if (once ? status !== 200 : status >= 400 && status < 500 && status !== 429)
          throw new TelegramError(status);
        const body = JSON.parse(Buffer.from(bytes).toString('utf8'));
        if (body.ok) return body.result as T;
        log('telegram_error', { method, status });
        wait = Math.max(pause, Number(body.parameters?.retry_after ?? 0) * 1000);
      } catch (error) {
        if (error instanceof TelegramError || stop?.aborted || once) throw error;
        log('telegram_error', { method, ...errorFields(error) });
      }
      await sleep(wait);
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
    }
  }

  async send(chatId: number, html: string, buttons?: Button[][]): Promise<number> {
    const message = await this.#call<TgMessage>('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
    });
    return message.message_id;
  }

  async edit(
    chatId: number,
    messageId: number,
    html: string,
    { buttons, once }: EditOptions = {},
  ): Promise<void> {
    const params = {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
    };
    await this.#call('editMessageText', params, { once });
  }

  async setCommands(commands: { command: string; description: string }[]): Promise<void> {
    await this.#call('setMyCommands', { commands });
  }

  async answer(callbackId: string, text?: string): Promise<void> {
    await this.#call('answerCallbackQuery', { callback_query_id: callbackId, ...(text && { text }) });
  }

  async download(fileId: string): Promise<Uint8Array> {
    const { log, sleep, token } = this.#options;
    for (let pause = 1000; ; pause = Math.min(pause * 2, MAX_PAUSE_MS)) {
      const file = await this.#call<{ file_path: string }>('getFile', { file_id: fileId });
      try {
        const url = `${API}/file/bot${token}/${file.file_path}`;
        const { status, bytes } = await this.#get(url, undefined, AbortSignal.timeout(60_000));
        if (status === 200) return bytes;
        if (status < 500 && status !== 429) throw new TelegramError(status);
        log('telegram_error', { method: 'download', status });
      } catch (error) {
        if (error instanceof TelegramError) throw error;
        log('telegram_error', { method: 'download', ...errorFields(error) });
      }
      await sleep(pause);
    }
  }

  /** Long polling. `handle` must store the update before it returns: the next request confirms it. */
  async poll(handle: (update: TgUpdate) => void, stop: AbortSignal): Promise<void> {
    const { log, sleep } = this.#options;
    let offset = 0;
    let pause = 1000;
    while (!stop.aborted) {
      try {
        const updates = await this.#call<TgUpdate[]>(
          'getUpdates',
          { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
          { stop },
        );
        for (const update of updates) {
          handle(update);
          offset = update.update_id + 1;
        }
        pause = 1000;
      } catch (error) {
        if (stop.aborted) return;
        // A wrong token, a second running copy or a storage error: keep trying, do not exit.
        log('poll_error', errorFields(error));
        await sleep(pause);
        pause = Math.min(pause * 2, MAX_PAUSE_MS);
      }
    }
  }
}
