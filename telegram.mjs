import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function sameValue(left, right) {
  const actual = Buffer.from(left ?? '');
  const expected = Buffer.from(right ?? '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function telegramUser(initData, token) {
  if (!initData || initData.length > 8192 || !token) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  params.delete('hash');
  if (!/^[a-f0-9]{64}$/.test(hash ?? '') || new Set(params.keys()).size !== [...params].length) return null;
  params.sort();
  const check = [...params].map(([key, value]) => key + '=' + value).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const computed = createHmac('sha256', secret).update(check).digest('hex');
  const age = Date.now() / 1000 - Number(params.get('auth_date'));
  if (!sameValue(hash, computed) || !Number.isFinite(age) || age < -60 || age > 86400) return null;
  try {
    const user = JSON.parse(params.get('user'));
    return Number.isSafeInteger(user?.id) && user.id > 0 ? user : null;
  } catch {
    return null;
  }
}

export function getConfig(demo = false) {
  const env = process.env;
  const productionUrl = env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + env.VERCEL_PROJECT_PRODUCTION_URL : '';
  const config = {
    demo, host: demo ? '127.0.0.1' : env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3000),
    database: env.DATABASE_PATH || (demo ? 'data/demo.sqlite' : 'data/sient-search.sqlite'),
    sheetsUrl: demo ? undefined : env.SHEETS_SCRIPT_URL,
    sheetsSecret: demo ? undefined : env.SHEETS_SHARED_SECRET,
    token: env.BOT_TOKEN,
    bot: (env.BOT_USERNAME || '').replace(/^@/, ''),
    admin: demo ? 103 : Number(env.ADMIN_TELEGRAM_ID),
    publicUrl: (env.PUBLIC_URL || productionUrl).replace(/\/$/, ''),
    webhookSecret: env.WEBHOOK_SECRET,
    cronSecret: env.CRON_SECRET,
  };
  if (!demo) {
    const valid =
      /^\d+:[\w-]{20,}$/.test(config.token ?? '') &&
      /^[A-Za-z0-9_]{5,32}$/.test(config.bot) &&
      Number.isSafeInteger(config.admin) && config.admin > 0 &&
      /^https:\/\/[^/?#]+$/.test(config.publicUrl) &&
      /^[A-Za-z0-9_-]{24,256}$/.test(config.webhookSecret ?? '');
    if (!valid) throw new Error('Заполните BOT_TOKEN, BOT_USERNAME, ADMIN_TELEGRAM_ID, PUBLIC_URL и WEBHOOK_SECRET в .env. Для локальной демонстрации используйте npm run demo.');
  }
  return config;
}

export function appLink(config, parameter = '') {
  if (config.demo) return parameter ? '/?start=' + encodeURIComponent(parameter) : '/';
  return 'https://t.me/' + config.bot + '?startapp' + (parameter ? '=' + encodeURIComponent(parameter) : '');
}

export async function telegramApi(config, method, data) {
  const response = await fetch('https://api.telegram.org/bot' + config.token + '/' + method, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data), signal: AbortSignal.timeout(12000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const error = new Error('Ошибка Telegram API (' + (result.error_code || response.status) + ')');
    error.code = result.error_code || response.status;
    error.retryAfter = result.parameters?.retry_after;
    throw error;
  }
  return result.result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--generate-secret')) {
    console.log(randomBytes(32).toString('base64url'));
  } else {
    try {
      const config = getConfig();
      const bot = await telegramApi(config, 'getMe', {});
      if (bot.username?.toLowerCase() !== config.bot.toLowerCase()) throw new Error('BOT_USERNAME не совпадает с именем бота для указанного токена.');
      await telegramApi(config, 'setWebhook', {
        url: config.publicUrl + '/telegram/webhook', secret_token: config.webhookSecret,
        allowed_updates: ['message', 'my_chat_member', 'callback_query'],
      });
      console.log('Webhook зарегистрирован. Ссылка Mini App: ' + appLink(config));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
