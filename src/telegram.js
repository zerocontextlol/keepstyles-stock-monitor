export function formatHktTime(date = new Date(), timezone = 'Asia/Hong_Kong') {
  try {
    return new Intl.DateTimeFormat('zh-HK', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class TelegramNotifier {
  constructor({ botToken, chatIds, timezone = 'Asia/Hong_Kong', fetchImpl = fetch }) {
    this.botToken = botToken;
    this.chatIds = chatIds || [];
    this.timezone = timezone;
    this.fetchImpl = fetchImpl;
  }

  isConfigured() {
    return Boolean(this.botToken && this.chatIds.length > 0);
  }

  async sendMessage(text, { buttonText, buttonUrl, silent = false } = {}) {
    if (!this.isConfigured()) {
      return { ok: false, skipped: true, reason: 'Telegram 未設定 (缺少 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID)' };
    }

    const endpoint = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const results = [];

    for (const chatId of this.chatIds) {
      const payload = {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: false,
        disable_notification: silent,
      };

      if (buttonText && buttonUrl) {
        payload.reply_markup = {
          inline_keyboard: [[{ text: buttonText, url: buttonUrl }]],
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const resp = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          results.push({
            chatId,
            ok: false,
            error: data.description || `HTTP ${resp.status}`,
          });
        } else {
          results.push({ chatId, ok: true, messageId: data.result?.message_id });
        }
      } catch (err) {
        results.push({ chatId, ok: false, error: err.message });
      } finally {
        clearTimeout(timer);
      }
    }

    const allOk = results.every((r) => r.ok);
    return { ok: allOk, results };
  }

  async sendInStockAlert(item, checkResult, { isReminder = false, quantityIncreased = false } = {}) {
    const header = isReminder
      ? '🔔 <b>【持續有貨提醒】</b>'
      : quantityIncreased
        ? '🚨 <b>【補貨數量增加！】</b>'
        : '🚨🔥 <b>【有貨喇！即刻搶！】</b>';

    const qtyLabel = checkResult.unlimited ? '不限量' : `${checkResult.quantity} 件`;
    const lines = [
      header,
      '',
      `🛍 <b>商品</b>：${escapeHtml(item.name)}`,
      `💰 <b>售價</b>：${escapeHtml(item.price)}`,
      `📦 <b>現時庫存</b>：<b>${escapeHtml(qtyLabel)}</b>`,
      `⏱ <b>偵測時間</b>：${escapeHtml(formatHktTime(new Date(), this.timezone))} (HKT)`,
      '',
      `👉 <a href="${escapeHtml(item.productUrl)}">直接打開商品頁搶購</a>`,
    ];

    return this.sendMessage(lines.join('\n'), {
      buttonText: `🛒 立即搶購 ${item.shortName}`,
      buttonUrl: item.productUrl,
      silent: false,
    });
  }

  async sendSoldOutNotice(item) {
    const lines = [
      `ℹ️ <b>【已重新售完】</b>`,
      `🛍 ${escapeHtml(item.name)} 目前已變回售完，系統會繼續 24/7 監控下一波釋單。`,
      `⏱ ${escapeHtml(formatHktTime(new Date(), this.timezone))} (HKT)`,
    ];
    return this.sendMessage(lines.join('\n'), { silent: true });
  }

  async sendStartupNotice(items, intervalMs, mode) {
    const list = items.map((i) => `• ${escapeHtml(i.name)} (${escapeHtml(i.price)})`).join('\n');
    const lines = [
      '✅ <b>Keepstyles 補貨監控已啟動</b>',
      '',
      '👀 <b>監控清單</b>：',
      list,
      '',
      `⚡ <b>模式</b>：${mode === 'cron' ? '雲端排程喚醒 (Cron Burst)' : `24/7 持續監控（每 ${(intervalMs / 1000).toFixed(1)} 秒）`}`,
      `⏱ <b>啟動時間</b>：${escapeHtml(formatHktTime(new Date(), this.timezone))} (HKT)`,
    ];
    return this.sendMessage(lines.join('\n'), { silent: true });
  }

  async sendErrorAlert(message) {
    const lines = [
      '⚠️ <b>【監控異常提醒】</b>',
      escapeHtml(message),
      `⏱ ${escapeHtml(formatHktTime(new Date(), this.timezone))} (HKT)`,
    ];
    return this.sendMessage(lines.join('\n'), { silent: false });
  }

  async sendTestMessage() {
    const lines = [
      '🧪 <b>測試通知成功！</b>',
      '你的 Keepstyles 補貨監控 Telegram Bot 已成功連線。',
      '一旦「帆布包_大（咖啡）」或「行李吊牌」有貨，你會喺 1 秒內收到搶購通知！',
      `⏱ ${escapeHtml(formatHktTime(new Date(), this.timezone))} (HKT)`,
    ];
    return this.sendMessage(lines.join('\n'), {
      buttonText: '🔗 打開 Keepstyles 活動頁',
      buttonUrl: 'https://www.keepstyles.com/pages/the-land-of-maybe',
      silent: false,
    });
  }
}
