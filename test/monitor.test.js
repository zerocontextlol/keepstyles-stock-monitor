import test from 'node:test';
import assert from 'node:assert/strict';
import { TARGET_ITEMS, loadConfig } from '../src/config.js';
import { evaluateProductStock, extractProductFromHtml } from '../src/shopline.js';
import { StockMonitor } from '../src/monitor.js';

const CANVAS_BAG_COFFEE = TARGET_ITEMS[0];
const LUGGAGE_TAG = TARGET_ITEMS[1];

test('canvas bag coffee stays sold out even when blue variation is in stock', () => {
  const payload = {
    data: {
      _id: '6b05a8a5b390ac3cc8e453f3',
      status: 'active',
      quantity: 12,
      in_stock: true,
      sold_out: false,
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [
        {
          key: '6b05a8a51610a0000ee77c97',
          fields_translations: { 'zh-hant': ['咖啡'] },
          quantity: 0,
          in_stock: false,
          sold_out: true,
        },
        {
          key: '6b05a8a51610a0000ee77c98',
          fields_translations: { 'zh-hant': ['藍'] },
          quantity: 12,
          in_stock: true,
          sold_out: false,
        },
      ],
    },
  };

  const res = evaluateProductStock(CANVAS_BAG_COFFEE, payload);
  assert.equal(res.inStock, false);
  assert.equal(res.quantity, 0);
});

test('canvas bag coffee detects restock immediately', () => {
  const payload = {
    data: {
      _id: '6b05a8a5b390ac3cc8e453f3',
      status: 'active',
      quantity: 3,
      in_stock: true,
      sold_out: false,
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [
        {
          key: '6b05a8a51610a0000ee77c97',
          fields_translations: { 'zh-hant': ['咖啡'] },
          quantity: 3,
          in_stock: true,
          sold_out: false,
        },
      ],
    },
  };

  const res = evaluateProductStock(CANVAS_BAG_COFFEE, payload);
  assert.equal(res.inStock, true);
  assert.equal(res.quantity, 3);
});

test('luggage tag handles Shopline sold_out=false quirk when quantity is 0', () => {
  const soldOutPayload = {
    data: {
      _id: '6b05a34ff73416211e4f8e39',
      status: 'active',
      quantity: 0,
      total_orderable_quantity: 0,
      in_stock: false,
      sold_out: false,
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [],
    },
  };
  assert.equal(evaluateProductStock(LUGGAGE_TAG, soldOutPayload).inStock, false);

  const restockedPayload = {
    data: {
      ...soldOutPayload.data,
      quantity: 2,
      total_orderable_quantity: 2,
      in_stock: true,
    },
  };
  const res = evaluateProductStock(LUGGAGE_TAG, restockedPayload);
  assert.equal(res.inStock, true);
  assert.equal(res.quantity, 2);
});

test('HTML fallback parser extracts embedded Shopline product JSON', () => {
  const sampleProduct = { _id: 'test-id', title: "Hebe's Bag", quantity: 5, in_stock: true };
  const escaped = JSON.stringify(sampleProduct)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"');
  const html = `<script>app.value('product', JSON.parse('${escaped}'));</script>`;
  const parsed = extractProductFromHtml(html);
  assert.equal(parsed._id, 'test-id');
  assert.equal(parsed.quantity, 5);
});

test('StockMonitor triggers immediate alert on restock, respects cooldown, and backs off on 429', async () => {
  const alerts = [];
  const soldOuts = [];
  const fakeNotifier = {
    isConfigured: () => true,
    sendInStockAlert: async (item, res, opts) => {
      alerts.push({ id: item.id, qty: res.quantity, opts });
      return { ok: true };
    },
    sendSoldOutNotice: async (item) => {
      soldOuts.push(item.id);
      return { ok: true };
    },
    sendStartupNotice: async () => ({ ok: true }),
    sendErrorAlert: async () => ({ ok: true }),
  };

  let step = 0;
  const fakeFetchStock = async (item) => {
    if (step === 0) {
      return { inStock: false, quantity: 0, unlimited: false, latencyMs: 100, checkedAt: new Date().toISOString(), source: 'api' };
    }
    if (step === 1) {
      // Canvas bag coffee restocks!
      if (item.id === CANVAS_BAG_COFFEE.id) {
        return { inStock: true, quantity: 2, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
      }
      return { inStock: false, quantity: 0, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
    }
    if (step === 2) {
      // Still 2 in stock within cooldown -> should NOT re-alert
      if (item.id === CANVAS_BAG_COFFEE.id) {
        return { inStock: true, quantity: 2, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
      }
      return { inStock: false, quantity: 0, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
    }
    if (step === 3) {
      // Quantity increased from 2 -> 5 -> SHOULD alert immediately!
      if (item.id === CANVAS_BAG_COFFEE.id) {
        return { inStock: true, quantity: 5, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
      }
      return { inStock: false, quantity: 0, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
    }
    if (step === 4) {
      // Sold out again -> notify sold out
      return { inStock: false, quantity: 0, unlimited: false, latencyMs: 90, checkedAt: new Date().toISOString(), source: 'api' };
    }
    // Step 5: rate limit error -> triggers backoff
    const err = new Error('HTTP 429');
    err.rateLimited = true;
    throw err;
  };

  const config = loadConfig({ POLL_INTERVAL_MS: '3000', REMIND_COOLDOWN_MS: '60000' });
  const monitor = new StockMonitor({
    config,
    items: TARGET_ITEMS,
    notifier: fakeNotifier,
    fetchStockImpl: fakeFetchStock,
  });

  await monitor.checkAll(); // step 0: initial sold out
  assert.equal(alerts.length, 0);

  step = 1;
  await monitor.checkAll(); // step 1: restock -> alert #1
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].id, CANVAS_BAG_COFFEE.id);
  assert.equal(alerts[0].qty, 2);

  step = 2;
  await monitor.checkAll(); // step 2: same qty within cooldown -> no new alert
  assert.equal(alerts.length, 1);

  step = 3;
  await monitor.checkAll(); // step 3: qty increased -> alert #2
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].opts.quantityIncreased, true);

  step = 4;
  await monitor.checkAll(); // step 4: sold out again
  assert.equal(soldOuts.length, 1);
  assert.equal(soldOuts[0], CANVAS_BAG_COFFEE.id);

  step = 5;
  await monitor.checkAll(); // step 5: HTTP 429 -> backoff engaged
  assert.ok(monitor.backoffMs >= 15000);
});
