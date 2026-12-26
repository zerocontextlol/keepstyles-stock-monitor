import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, TARGET_ITEMS } from './config.js';
import { TelegramNotifier } from './telegram.js';
import { StockMonitor } from './monitor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

/**
 * Lightweight .env loader (no external dependencies).
 * Existing process.env values always take precedence.
 */
function loadDotEnv(envPath = path.resolve(__dirname, '../.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function sendJson(res, statusCode, body) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(json);
}

async function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function isAuthorized(req, urlObj, secret) {
  if (!secret) return true;
  const headerSecret = req.headers['x-api-secret'] || '';
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const querySecret = urlObj.searchParams.get('secret') || '';
  return headerSecret === secret || bearer === secret || querySecret === secret;
}

export function createApp(customConfig) {
  const config = customConfig || loadConfig();
  const notifier = new TelegramNotifier({
    botToken: config.telegramBotToken,
    chatIds: config.telegramChatIds,
    timezone: config.timezone,
  });

  const monitor = new StockMonitor({
    config,
    items: TARGET_ITEMS,
    notifier,
  });

  const indexHtmlPath = path.join(PUBLIC_DIR, 'index.html');

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = urlObj;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // Health check for Cloud Run / Docker / Fly.io / Render
      if (pathname === '/healthz' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          mode: config.monitorMode,
          paused: monitor.paused,
          totalChecks: monitor.totalChecks,
          uptimeSeconds: Math.floor((Date.now() - Date.parse(monitor.startedAt)) / 1000),
        });
      }

      // Dashboard HTML
      if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
        const html = fs.readFileSync(indexHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        return res.end(html);
      }

      // Public read-only status snapshot
      if (pathname === '/api/status' && method === 'GET') {
        return sendJson(res, 200, {
          ...monitor.getSnapshot(),
          requiresSecret: Boolean(config.apiSecret),
        });
      }

      // Live Server-Sent Events stream
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const sendEvent = (data) => {
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        };

        sendEvent({
          type: 'snapshot',
          data: { ...monitor.getSnapshot(), requiresSecret: Boolean(config.apiSecret) },
        });

        const unsubscribe = monitor.subscribe((evt) => sendEvent(evt));
        const heartbeat = setInterval(() => {
          res.write(': heartbeat\n\n');
        }, 20000);

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
        return;
      }

      // Protected control & cron endpoints
      if (pathname === '/api/cron' && (method === 'GET' || method === 'POST')) {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized (missing or invalid API_SECRET)' });
        }
        const duration = Number(urlObj.searchParams.get('duration') || '55');
        const result = await monitor.runBurst(duration);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/check' && method === 'POST') {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        const snapshot = await monitor.checkAll();
        return sendJson(res, 200, { ok: true, snapshot });
      }

      if (pathname === '/api/pause' && method === 'POST') {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        monitor.setPaused(true);
        return sendJson(res, 200, { ok: true, paused: true });
      }

      if (pathname === '/api/resume' && method === 'POST') {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        monitor.setPaused(false);
        return sendJson(res, 200, { ok: true, paused: false });
      }

      if (pathname === '/api/interval' && method === 'POST') {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        const body = await readJsonBody(req);
        const updated = monitor.setPollInterval(body.intervalMs);
        return sendJson(res, 200, { ok: true, pollIntervalMs: updated });
      }

      if (pathname === '/api/test-telegram' && method === 'POST') {
        if (!isAuthorized(req, urlObj, config.apiSecret)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        const result = await notifier.sendTestMessage();
        monitor.addLog(
          result.ok ? 'info' : 'warn',
          result.ok
            ? '已發送測試 Telegram 通知'
            : `測試 Telegram 失敗：${result.reason || JSON.stringify(result.results)}`
        );
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  return { server, monitor, notifier, config };
}

// Entrypoint when run directly
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  loadDotEnv();
  const { server, monitor, config } = createApp();

  server.listen(config.port, config.host, () => {
    console.log(
      `[Keepstyles Monitor] Listening on http://${config.host}:${config.port} (mode=${config.monitorMode}, interval=${config.pollIntervalMs}ms)`
    );
    monitor.start().catch((err) => {
      console.error('[Keepstyles Monitor] Startup error:', err);
    });
  });

  const shutdown = () => {
    console.log('[Keepstyles Monitor] Shutting down...');
    monitor.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
