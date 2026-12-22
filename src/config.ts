export interface Config {
  telegramToken: string;
  telegramProxy: string;
  allowedUsers: Set<number>;
  bitrixWebhook: string;
  yandexKey: string;
  yandexFolder: string;
  dbPath: string;
  /** the owner's switch: without it the bot only shows what it would move */
  movesEnabled: boolean;
  /** the Telegram id of the owner: he hears at once what a user could not do */
  ownerId: number | undefined;
}

/** Throws with the names of the bad variables, never with their values. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const bad: string[] = [];
  const get = (name: string, ok: (v: string) => boolean = (v) => v !== ''): string => {
    const value = env[name]?.trim() ?? '';
    if (!ok(value)) bad.push(name);
    return value;
  };
  const url = (protocol: string) => (v: string) => URL.canParse(v) && new URL(v).protocol === protocol;
  const config = {
    telegramToken: get('TELEGRAM_BOT_TOKEN', (v) => /^\d+:[\w-]+$/.test(v)),
    telegramProxy: get('TELEGRAM_PROXY_URL', url('socks5:')),
    allowedUsers: new Set(
      get('ALLOWED_USER_IDS', (v) => /^\d+(\s*,\s*\d+)*$/.test(v))
        .split(',')
        .map(Number),
    ),
    bitrixWebhook: get('BITRIX_WEBHOOK_URL', url('https:')).replace(/\/*$/, '/'),
    yandexKey: get('YC_API_KEY'),
    yandexFolder: get('YC_FOLDER_ID'),
    dbPath: get('DB_PATH'),
    movesEnabled: get('MOVES_ENABLED', (v) => v === '' || v === 'false' || v === 'true') === 'true',
    ownerId: Number(get('OWNER_USER_ID', (v) => /^\d*$/.test(v))) || undefined,
  };
  if (bad.length > 0) throw new Error(`Missing or wrong settings: ${bad.join(', ')}`);
  return config;
}
