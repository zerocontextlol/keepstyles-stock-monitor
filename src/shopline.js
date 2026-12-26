import { BASE_URL, MERCHANT_ID } from './config.js';

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-TW,zh-HK;q=0.9,zh;q=0.8,en;q=0.7',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  Referer: `${BASE_URL}/pages/the-land-of-maybe`,
};

/**
 * Evaluate stock status for a configured item against a Shopline product object.
 * Verified against live Keepstyles (Shopline) API responses.
 */
export function evaluateProductStock(item, productData) {
  if (!productData || typeof productData !== 'object') {
    throw new Error('Empty or invalid product payload');
  }

  const product = productData.data && typeof productData.data === 'object' ? productData.data : productData;
  const isActive = product.status === 'active' || product.status === undefined;
  const unlimited = Boolean(product.unlimited_quantity);
  const outOfStockOrderable = Boolean(product.out_of_stock_orderable);

  // Variation-level check (e.g., 帆布包_大 -> 咖啡)
  if (item.variationKey || item.variationLabel) {
    const variations = Array.isArray(product.variations) ? product.variations : [];
    let target = null;

    if (item.variationKey) {
      target = variations.find((v) => v.key === item.variationKey) || null;
    }
    if (!target && item.variationLabel) {
      target =
        variations.find((v) => {
          const labels = [
            ...(v.fields_translations?.['zh-hant'] || []),
            ...(v.fields_translations?.['zh-cn'] || []),
            ...(v.fields_translations?.en || []),
          ];
          return labels.some((lbl) => String(lbl).trim() === item.variationLabel);
        }) || null;
    }

    if (!target) {
      throw new Error(`Variation "${item.variationLabel || item.variationKey}" not found in product ${item.productId}`);
    }

    const quantity = Number(target.quantity ?? 0);
    const variationInStock =
      isActive &&
      (Boolean(target.in_stock) ||
        quantity > 0 ||
        (unlimited && !target.sold_out) ||
        outOfStockOrderable);

    return {
      inStock: variationInStock,
      quantity: Number.isFinite(quantity) ? quantity : 0,
      unlimited,
      status: product.status || 'unknown',
      updatedAt: product.updated_at || null,
      variationKey: target.key || item.variationKey,
      variationSoldOut: Boolean(target.sold_out),
      source: 'api',
    };
  }

  // Single-SKU product check (e.g., 行李吊牌)
  const quantity = Number(product.total_orderable_quantity ?? product.quantity ?? 0);
  const inStock =
    isActive &&
    (Boolean(product.in_stock) ||
      quantity > 0 ||
      unlimited ||
      outOfStockOrderable);

  return {
    inStock,
    quantity: Number.isFinite(quantity) ? quantity : 0,
    unlimited,
    status: product.status || 'unknown',
    updatedAt: product.updated_at || null,
    variationKey: null,
    variationSoldOut: !inStock,
    source: 'api',
  };
}

/**
 * Fallback parser: extract embedded Shopline `app.value('product', JSON.parse('...'))` from HTML.
 */
export function extractProductFromHtml(html) {
  const match = html.match(/app\.value\(['"]product['"],\s*JSON\.parse\('((?:\\.|[^'\\])*)'\)\)/);
  if (!match) {
    throw new Error('Could not find embedded Shopline product JSON in HTML');
  }
  const escaped = match[1];
  // Convert JS single-quoted string literal to a valid double-quoted JSON string, then parse twice.
  const asDoubleQuoted = `"${escaped.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`;
  const jsonText = JSON.parse(asDoubleQuoted);
  return JSON.parse(jsonText);
}

/**
 * Fetch live stock status for a single item from Keepstyles.
 * Tries the lightweight Shopline JSON API first (~15 KB), falling back to HTML parsing if needed.
 */
export async function fetchItemStock(item, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const apiUrl = `${BASE_URL}/api/merchants/${MERCHANT_ID}/products/${item.productId}`;
  const startedAt = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(apiUrl, {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (response.status === 429 || response.status === 403) {
      const err = new Error(`HTTP ${response.status} rate-limited or blocked by Keepstyles`);
      err.statusCode = response.status;
      err.rateLimited = true;
      err.latencyMs = latencyMs;
      throw err;
    }

    if (response.ok) {
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const json = await response.json();
        const result = evaluateProductStock(item, json);
        return {
          ...result,
          latencyMs,
          httpStatus: response.status,
          checkedAt: new Date().toISOString(),
        };
      }
    }

    // Fallback to product HTML page if JSON API returned non-200 or non-JSON
    const htmlResp = await fetchImpl(item.productUrl, {
      method: 'GET',
      headers: {
        ...DEFAULT_HEADERS,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });

    const totalLatencyMs = Date.now() - startedAt;
    if (htmlResp.status === 429 || htmlResp.status === 403) {
      const err = new Error(`HTTP ${htmlResp.status} on HTML fallback`);
      err.statusCode = htmlResp.status;
      err.rateLimited = true;
      err.latencyMs = totalLatencyMs;
      throw err;
    }
    if (!htmlResp.ok) {
      const err = new Error(`HTTP ${htmlResp.status} from Keepstyles`);
      err.statusCode = htmlResp.status;
      err.latencyMs = totalLatencyMs;
      throw err;
    }

    const html = await htmlResp.text();
    const productJson = extractProductFromHtml(html);
    const result = evaluateProductStock(item, productJson);
    return {
      ...result,
      source: 'html-fallback',
      latencyMs: totalLatencyMs,
      httpStatus: htmlResp.status,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}
