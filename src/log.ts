// JSON lines with ids and counts only (SPEC §11). Never pass names, phones, texts or URLs here.

export type Fields = Record<string, string | number | boolean | null | undefined>;
export type Log = (event: string, fields?: Fields) => void;

export const stdoutLog: Log = (event, fields) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
};

/**
 * What may be logged about an error. The message is left out on purpose: it can hold the webhook URL,
 * the bot token (it is a part of the URL) or a piece of the text.
 */
export function errorFields(error: unknown): Fields {
  const e = error as { name?: string; code?: unknown; cause?: { code?: unknown }; stack?: string };
  const frame = e?.stack?.split('\n').find((l) => /^\s+at .*\/src\//.test(l));
  return {
    error: String(e?.name ?? 'unknown'),
    code: String(e?.code ?? e?.cause?.code ?? ''),
    at: frame?.match(/src\/[\w-]+\.ts:\d+/)?.[0],
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
