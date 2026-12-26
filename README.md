# Keepstyles 補貨即時監控（田馥甄《要去什麼地方》2026 周邊）

專為監控以下兩件 Keepstyles（Shopline）商品而設，零外部套件依賴（純 Node.js 20+）：

1. **有時淡有時濃帆布包_大（只監控「咖啡」色）**（NT$600）
   `https://www.keepstyles.com/products/2026-hebe-tien-the-land-of-maybe-canvas-bag-big-1`
2. **要去什麼地方行李吊牌**（NT$350）
   `https://www.keepstyles.com/products/2026-hebe-tien-the-land-of-maybe-luggage-tag-1`

### 核心特點
- **極速輕量查詢**：直接查詢 Shopline 無快取即時商品 JSON API（約 15 KB），比載入整個網頁快 25 倍，精準讀取單一顏色規格庫存（唔會因「藍」色有貨而誤報）。
- **自動備援與防封鎖**：若 JSON API 異常會自動切換 HTML 解析；遇 `429/403` 自動指數退避，恢復後回到每 3 秒檢查。
- **Telegram 即時搶購通知**：偵測到「售完 → 有貨」或庫存增加即時推播，附帶**「🛒 立即搶購」直達按鈕**。
- **雙運行模式**：支援 `continuous`（24/7 背景持續監控）及 `cron`（Cloud Run + Cloud Scheduler 每分鐘喚醒連續檢查 55 秒）。
- **即時網頁控制面板**：支援 SSE 即時更新、瀏覽器響鈴提示、有貨自動彈窗、一鍵測試 Telegram。

---

## 第一步：建立 Telegram Bot（約 2 分鐘）

1. 在 Telegram 搜尋 **`@BotFather`**，按「開始」並傳送：
   ```text
   /newbot
   ```
2. 跟指示輸入 Bot 名稱及用戶名（以 `bot` 結尾），完成後會取得一組 **`TELEGRAM_BOT_TOKEN`**（格式似 `123456789:AAH...`）。
3. **點一下剛建立嘅 Bot 連結，按「Start / 開始」**（一定要先同佢講一句說話，佢先可以主動 send 訊息俾你）。
4. 取得你嘅 **`TELEGRAM_CHAT_ID`**：
   - 在 Telegram 搜尋 **`@userinfobot`** 並按「開始」，佢會直接顯示你嘅 `Id`（一串數字）；**或**
   - 喺瀏覽器打開 `https://api.telegram.org/bot<你的BOT_TOKEN>/getUpdates`，搵 `"chat":{"id": 數字}`。

---

## 第二步：揀一個方式部署（完全唔使連呢邊嘅 Google 帳戶）

### 方案 A：部署到你「另一個 Google 帳戶」嘅 Google Cloud

> 提示：用你另一個 Google 帳戶登入 [Google Cloud Console](https://console.cloud.google.com/)，右上角打開 **Cloud Shell**，直接執行以下指令下載程式碼：
> ```bash
> git clone https://github.com/zerocontextlol/keepstyles-stock-monitor.git
> cd keepstyles-stock-monitor
> ```

#### 做法 A1：Cloud Run + Cloud Scheduler（推薦，幾乎零費用，每 3 秒檢查）
`MONITOR_MODE=cron` 配合 Cloud Scheduler 每分鐘呼叫一次 `/api/cron?duration=55`，每次請求入面每 3 秒檢查一次（每分鐘約 18 次），無須開啟昂貴嘅常駐 CPU：

```bash
# 1. 設定你嘅變數
export PROJECT_ID="你另一個帳戶嘅專案ID"
export REGION="asia-east1"   # 台灣機房，連 Keepstyles 延遲最低！
export TG_TOKEN="你嘅_TELEGRAM_BOT_TOKEN"
export TG_CHAT_ID="你嘅_TELEGRAM_CHAT_ID"
export API_SECRET="$(openssl rand -hex 16)"

gcloud config set project "$PROJECT_ID"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com cloudscheduler.googleapis.com

# 2. 部署到 Cloud Run
gcloud run deploy keepstyles-monitor \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --cpu 1 \
  --memory 256Mi \
  --max-instances 1 \
  --timeout 60 \
  --set-env-vars "MONITOR_MODE=cron,POLL_INTERVAL_MS=3000,TELEGRAM_BOT_TOKEN=${TG_TOKEN},TELEGRAM_CHAT_ID=${TG_CHAT_ID},API_SECRET=${API_SECRET},TZ=Asia/Hong_Kong"

# 3. 取得服務網址
export SERVICE_URL=$(gcloud run services describe keepstyles-monitor --region "$REGION" --format 'value(status.url)')
echo "Dashboard: $SERVICE_URL"

# 4. 建立每分鐘觸發嘅 Cloud Scheduler（免費額度包含 3 個排程）
gcloud scheduler jobs create http keepstyles-every-min \
  --location "$REGION" \
  --schedule "* * * * *" \
  --uri "${SERVICE_URL}/api/cron?duration=55&secret=${API_SECRET}" \
  --http-method GET \
  --attempt-deadline 60s
```

#### 做法 A2：Google Compute Engine 永久免費 `e2-micro` VM（真 24/7 Docker）
如果你喺 `us-west1` / `us-central1` / `us-east1` 開一台免費 `e2-micro` VM，裝好 Docker 之後：
```bash
cp .env.example .env
# 編輯 .env 填入 TELEGRAM_BOT_TOKEN 同 TELEGRAM_CHAT_ID
docker compose up -d
```

---

### 方案 B：部署到 Fly.io（香港機房 `hkg` 24/7 運行）

```bash
fly launch --no-deploy
fly secrets set TELEGRAM_BOT_TOKEN="你嘅Token" TELEGRAM_CHAT_ID="你嘅ChatID" API_SECRET="$(openssl rand -hex 16)"
fly deploy
```

---

### 方案 C：部署到 Railway 或 Render

1. 將呢個資料夾推送到你嘅 GitHub（私人或公開 Repo 皆可）。
2. 在 Railway 或 Render 選擇 **Deploy from GitHub**（會自動偵測 `Dockerfile` 或 `render.yaml`）。
3. 在環境變數頁面填入：
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID`
   - `POLL_INTERVAL_MS=3000`
   - `MONITOR_MODE=continuous`
   - `API_SECRET`（自訂一串隨機密碼）

---

### 方案 D：本機電腦直接運行（測試或長開）

需要 Node.js 20 或以上版本：

```bash
cp .env.example .env
# 編輯 .env 填入 TELEGRAM_BOT_TOKEN 同 TELEGRAM_CHAT_ID
npm start
```

啟動後打開瀏覽器前往 `http://localhost:8080`，按 **「📨 測試 Telegram 通知」** 確認手機即時收到通知即可！
