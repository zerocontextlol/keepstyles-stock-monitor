import { fetchItemStock } from './shopline.js';

const MAX_LOGS = 80;

export class StockMonitor {
  constructor({ config, items, notifier, fetchStockImpl = fetchItemStock }) {
    this.config = config;
    this.items = items;
    this.notifier = notifier;
    this.fetchStockImpl = fetchStockImpl;

    this.startedAt = new Date().toISOString();
    this.paused = false;
    this.runningTick = false;
    this.burstRunning = false;
    this.timer = null;

    this.pollIntervalMs = config.pollIntervalMs;
    this.backoffMs = 0;
    this.totalChecks = 0;
    this.totalAlertsSent = 0;
    this.consecutiveErrors = 0;
    this.errorAlerted = false;

    this.subscribers = new Set();
    this.logs = [];
    this.states = new Map();

    for (const item of items) {
      this.states.set(item.id, {
        ...item,
        status: 'pending', // 'in_stock' | 'sold_out' | 'error' | 'pending'
        inStock: false,
        quantity: 0,
        unlimited: false,
        lastCheckedAt: null,
        lastChangedAt: null,
        lastAlertAt: null,
        lastLatencyMs: null,
        lastError: null,
        productUpdatedAt: null,
        source: null,
      });
    }
  }

  addLog(level, message, meta = {}) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level, // 'info' | 'alert' | 'warn' | 'error'
      message,
      ...meta,
    };
    this.logs.unshift(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
    this.broadcast({ type: 'log', entry });
    return entry;
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  broadcast(payload) {
    for (const listener of this.subscribers) {
      try {
        listener(payload);
      } catch {
        // Ignore broken client listeners
      }
    }
  }

  getSnapshot() {
    return {
      startedAt: this.startedAt,
      uptimeSeconds: Math.floor((Date.now() - Date.parse(this.startedAt)) / 1000),
      monitorMode: this.config.monitorMode,
      paused: this.paused,
      pollIntervalMs: this.pollIntervalMs,
      effectiveIntervalMs: Math.max(this.pollIntervalMs, this.backoffMs),
      backoffMs: this.backoffMs,
      totalChecks: this.totalChecks,
      totalAlertsSent: this.totalAlertsSent,
      consecutiveErrors: this.consecutiveErrors,
      telegramConfigured: this.notifier.isConfigured(),
      items: Array.from(this.states.values()),
      logs: this.logs.slice(0, 40),
    };
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.addLog('info', this.paused ? '監控已暫停' : '監控已恢復運行');
    if (!this.paused && this.config.monitorMode === 'continuous') {
      this.scheduleNext(200);
    }
    this.broadcast({ type: 'snapshot', data: this.getSnapshot() });
  }

  setPollInterval(ms) {
    const clamped = Math.max(
      this.config.minPollIntervalMs,
      Math.min(this.config.maxPollIntervalMs, Number(ms) || this.config.pollIntervalMs)
    );
    this.pollIntervalMs = clamped;
    this.addLog('info', `檢查間隔已更新為 ${(clamped / 1000).toFixed(1)} 秒`);
    this.broadcast({ type: 'snapshot', data: this.getSnapshot() });
    return clamped;
  }

  async start() {
    this.addLog(
      'info',
      `監控系統啟動（模式：${this.config.monitorMode}，間隔：${(this.pollIntervalMs / 1000).toFixed(1)} 秒）`
    );

    if (this.config.notifyOnStartup && this.notifier.isConfigured()) {
      const res = await this.notifier.sendStartupNotice(
        this.items,
        this.pollIntervalMs,
        this.config.monitorMode
      );
      if (res.ok) {
        this.addLog('info', '已發送 Telegram 啟動確認通知');
      } else {
        this.addLog('warn', `Telegram 啟動通知失敗：${JSON.stringify(res.results || res.reason)}`);
      }
    }

    if (this.config.monitorMode === 'continuous') {
      await this.checkAll();
      this.scheduleNext();
    } else {
      // In cron mode, do one initial check so dashboard has fresh state on cold start
      await this.checkAll();
    }
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  scheduleNext(overrideMs) {
    if (this.timer) clearTimeout(this.timer);
    if (this.config.monitorMode !== 'continuous') return;

    const baseDelay = overrideMs ?? Math.max(this.pollIntervalMs, this.backoffMs);
    // Add +/- 15% jitter to avoid mechanical request spikes
    const jitter = baseDelay * (0.85 + Math.random() * 0.3);
    this.timer = setTimeout(async () => {
      if (!this.paused) {
        await this.checkAll();
      }
      this.scheduleNext();
    }, Math.round(jitter));
  }

  async checkAll() {
    if (this.runningTick) {
      return { skipped: true, reason: 'Check already in progress' };
    }
    this.runningTick = true;
    this.totalChecks += 1;

    let anyRateLimited = false;
    let allFailed = true;
    let firstErrorMsg = null;

    try {
      const settled = await Promise.allSettled(
        this.items.map((item) =>
          this.fetchStockImpl(item, { timeoutMs: this.config.requestTimeoutMs })
        )
      );

      for (let i = 0; i < this.items.length; i += 1) {
        const item = this.items[i];
        const prev = this.states.get(item.id);
        const outcome = settled[i];

        if (outcome.status === 'fulfilled') {
          allFailed = false;
          const res = outcome.value;
          const wasInitialized = prev.status === 'in_stock' || prev.status === 'sold_out';
          const wasInStock = prev.inStock;
          const prevQty = prev.quantity;
          const nowMs = Date.now();
          const lastAlertMs = prev.lastAlertAt ? Date.parse(prev.lastAlertAt) : 0;

          const nextState = {
            ...prev,
            status: res.inStock ? 'in_stock' : 'sold_out',
            inStock: res.inStock,
            quantity: res.quantity,
            unlimited: res.unlimited,
            lastCheckedAt: res.checkedAt,
            lastLatencyMs: res.latencyMs,
            lastError: null,
            productUpdatedAt: res.updatedAt,
            source: res.source,
          };

          if (res.inStock) {
            const newlyRestocked = !wasInStock;
            const quantityIncreased = wasInStock && res.quantity > prevQty;
            const reminderDue = wasInStock && nowMs - lastAlertMs >= this.config.remindCooldownMs;

            if (newlyRestocked || quantityIncreased || reminderDue) {
              nextState.lastAlertAt = new Date().toISOString();
              if (newlyRestocked) nextState.lastChangedAt = nextState.lastAlertAt;
              this.states.set(item.id, nextState);

              const reasonText = newlyRestocked
                ? '偵測到有貨！'
                : quantityIncreased
                  ? `庫存增加 (${prevQty} → ${res.quantity})！`
                  : '持續有貨提醒';

              this.addLog('alert', `🔥 ${item.name} ${reasonText}（庫存：${res.quantity}）`, {
                itemId: item.id,
                quantity: res.quantity,
                inStock: true,
              });

              const tg = await this.notifier.sendInStockAlert(item, res, {
                isReminder: !newlyRestocked && !quantityIncreased,
                quantityIncreased,
              });
              if (tg.ok) {
                this.totalAlertsSent += 1;
                this.addLog('info', `已發送 Telegram 搶購通知：${item.shortName}`);
              } else if (!tg.skipped) {
                this.addLog('error', `Telegram 發送失敗：${JSON.stringify(tg.results)}`);
              }
            } else {
              this.states.set(item.id, nextState);
            }
          } else {
            // Currently sold out
            if (wasInitialized && wasInStock) {
              nextState.lastChangedAt = new Date().toISOString();
              this.addLog('warn', `${item.name} 已重新售完（繼續監控中）`, {
                itemId: item.id,
                inStock: false,
              });
              await this.notifier.sendSoldOutNotice(item);
            }
            this.states.set(item.id, nextState);
          }
        } else {
          const err = outcome.reason || new Error('Unknown fetch error');
          if (err.rateLimited) anyRateLimited = true;
          if (!firstErrorMsg) firstErrorMsg = `${item.shortName}: ${err.message}`;

          this.states.set(item.id, {
            ...prev,
            status: 'error',
            lastCheckedAt: new Date().toISOString(),
            lastLatencyMs: err.latencyMs ?? null,
            lastError: err.message,
          });
        }
      }

      if (anyRateLimited) {
        this.backoffMs = this.backoffMs
          ? Math.min(this.backoffMs * 2, 120000)
          : 15000;
        this.addLog(
          'warn',
          `網站限流，自動放慢檢查間隔至 ${(this.backoffMs / 1000).toFixed(0)} 秒以防封鎖`
        );
      } else if (!allFailed && this.backoffMs > 0) {
        this.backoffMs = 0;
        this.addLog('info', `連線恢復正常，回到 ${(this.pollIntervalMs / 1000).toFixed(1)} 秒間隔`);
      }

      if (allFailed) {
        this.consecutiveErrors += 1;
        this.addLog('error', `檢查失敗 (${this.consecutiveErrors})：${firstErrorMsg}`);
        if (this.consecutiveErrors >= this.config.errorAlertThreshold && !this.errorAlerted) {
          this.errorAlerted = true;
          await this.notifier.sendErrorAlert(
            `連續 ${this.consecutiveErrors} 次檢查失敗：${firstErrorMsg}`
          );
        }
      } else {
        if (this.errorAlerted) {
          this.addLog('info', '連線已從連續錯誤中恢復');
        }
        this.consecutiveErrors = 0;
        this.errorAlerted = false;
      }

      const snapshot = this.getSnapshot();
      this.broadcast({ type: 'snapshot', data: snapshot });
      return snapshot;
    } finally {
      this.runningTick = false;
    }
  }

  /**
   * Run a bounded burst loop for Cloud Scheduler + Cloud Run (scale-to-zero) deployments.
   * For example: Cloud Scheduler invokes /api/cron?duration=55 once per minute,
   * checking every ~3 seconds inside the HTTP request lifecycle.
   */
  async runBurst(durationSec = 55) {
    if (this.burstRunning) {
      return { skipped: true, reason: 'Burst already running' };
    }
    this.burstRunning = true;
    const clampedSec = Math.max(1, Math.min(58, Number(durationSec) || 55));
    const endAt = Date.now() + clampedSec * 1000;
    let cycles = 0;

    try {
      while (Date.now() < endAt && !this.paused) {
        await this.checkAll();
        cycles += 1;

        const delay = Math.max(this.pollIntervalMs, this.backoffMs);
        const remaining = endAt - Date.now();
        if (remaining <= 500) break;

        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
      }
      return { ok: true, cycles, snapshot: this.getSnapshot() };
    } finally {
      this.burstRunning = false;
    }
  }
}
