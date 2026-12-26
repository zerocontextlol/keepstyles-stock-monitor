// Configuration for Keepstyles (Shopline) Stock Monitor

export const MERCHANT_ID = '594c83239f9a4ff00f00631d';
export const BASE_URL = 'https://www.keepstyles.com';

export const TARGET_ITEMS = [
  {
    id: 'canvas-bag-big-coffee',
    name: '有時淡有時濃帆布包_大（咖啡）',
    shortName: '帆布包_大（咖啡）',
    price: 'NT$600',
    productId: '6b05a8a5b390ac3cc8e453f3',
    variationKey: '6b05a8a51610a0000ee77c97',
    variationLabel: '咖啡',
    productUrl: 'https://www.keepstyles.com/products/2026-hebe-tien-the-land-of-maybe-canvas-bag-big-1',
  },
  {
    id: 'luggage-tag',
    name: '要去什麼地方行李吊牌',
    shortName: '行李吊牌',
    price: 'NT$350',
    productId: '6b05a34ff73416211e4f8e39',
    variationKey: null,
    variationLabel: null,
    productUrl: 'https://www.keepstyles.com/products/2026-hebe-tien-the-land-of-maybe-luggage-tag-1',
  },
];

function parsePositiveInt(value, fallback, min = 0) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (Number.isNaN(n) || n < min) return fallback;
  return n;
}

export function loadConfig(env = process.env) {
  const mode = (env.MONITOR_MODE || 'continuous').toLowerCase();
  const chatIds = (env.TELEGRAM_CHAT_ID || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    port: parsePositiveInt(env.PORT, 8080, 1),
    host: env.HOST || '0.0.0.0',
    monitorMode: mode === 'cron' ? 'cron' : 'continuous',
    pollIntervalMs: parsePositiveInt(env.POLL_INTERVAL_MS, 3000, 1500),
    minPollIntervalMs: 1500,
    maxPollIntervalMs: 60000,
    requestTimeoutMs: parsePositiveInt(env.REQUEST_TIMEOUT_MS, 10000, 2000),
    remindCooldownMs: parsePositiveInt(env.REMIND_COOLDOWN_MS, 60000, 5000),
    errorAlertThreshold: parsePositiveInt(env.ERROR_ALERT_THRESHOLD, 10, 1),
    notifyOnStartup: String(env.NOTIFY_ON_STARTUP || 'true').toLowerCase() !== 'false',
    telegramBotToken: (env.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramChatIds: chatIds,
    apiSecret: (env.API_SECRET || '').trim(),
    timezone: env.TZ || 'Asia/Hong_Kong',
  };
}
