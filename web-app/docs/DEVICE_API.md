# IoT 裝置 API

## 連線與認證

1. 管理員登入後台，為指定裝置建立 API key。
2. 金鑰只會顯示一次；伺服器只保存 SHA-256 digest。
3. ESP32 將完整金鑰放在 `Authorization: Bearer <key>`。
4. 每個裝置使用獨立金鑰。疑似外洩時先建立替代金鑰、更新裝置，再撤銷舊金鑰。

LAN HTTP 只能防止未持有金鑰者呼叫 API，無法防止同網路側錄；不可信任網路請使用 HTTPS。

## 取得裝置設定

```http
GET /api/v1/device/config
Authorization: Bearer aqk_...
```

回應包含裝置設定、排程、建議輪詢秒數與 `control_authority: local-safety-first`。

## 上傳 telemetry

```http
POST /api/v1/device/telemetry
Authorization: Bearer aqk_...
Content-Type: application/json

{
  "ts": 1785715200,
  "event_id": "pond-a-000123",
  "readings": [
    {"metric": "temp_c", "value": 26.4, "unit": "°C"},
    {"metric": "water_level", "value": 77.8, "unit": "%", "status": "warning"}
  ],
  "metadata": {"firmware": "1.0.0", "rssi": -61}
}
```

`ts` 可使用 UTC ISO 8601、Unix seconds、Unix milliseconds 或 `null`。

`status` 可省略。有提供時只能是 `normal`、`warning`、`danger`、`missing`，伺服器照單全收；省略時由伺服器依上下限分級（見下方「上下限與自動分級」）。缺失資料可傳 `value: null, status: missing`。

`event_id` 可省略，用於斷線補傳或重送：同一裝置、同一 `event_id` 的批次只會存一次。重送時回應為 `{"accepted": 0, "duplicate": true, ...}`，裝置可據此確認伺服器早已收到，把該批從本機 outbox 移除。沒有 `event_id` 的重送會被當成新資料重複儲存。

`metric` 是泛用識別字，可加入未來感測器，不需要修改資料表。建議穩定使用英文 snake_case，顯示名稱與圖表設定由後台管理。

### 上下限與自動分級

全域上下限在後台「系統設定」的 `metric_limits`，格式為：

```json
{
  "do_mg_l": {"danger_low": 3.0, "warning_low": 5.0},
  "temp_c": {"danger_low": 18, "warning_low": 22, "warning_high": 30, "danger_high": 33}
}
```

數值小於等於 `*_low` 或大於等於 `*_high` 即進入該等級，四個欄位都可省略，但必須符合 `danger_low ≤ warning_low ≤ warning_high ≤ danger_high`。單一裝置可在設定裡用 `limits` 覆蓋（同樣格式）。這些上下限也會畫在折線圖上，並用來判斷卡片上預測箭頭的顏色。

## 回報事件

```http
POST /api/v1/device/events
Authorization: Bearer aqk_...
Content-Type: application/json

{
  "event_type": "topoff.blocked",
  "severity": "warning",
  "title": "補水已由本機安全規則阻擋",
  "detail": "浮球開關讀值矛盾，未啟動幫浦",
  "payload": {"float_high": true, "float_low": true}
}
```

若後台開啟 Alarm API，`warning`／`danger` 事件也會進入 alarm outbox。

## 命令輪詢與 ACK

```http
GET /api/v1/device/commands/next
Authorization: Bearer aqk_...
```

沒有命令時回傳 `{"command": null}`。取得命令後，裝置依序：

1. 驗證命令在本機 allowlist。
2. 檢查感測器、新鮮度、上下限、冷卻時間與最大運轉時間。
3. 執行或拒絕。
4. 回報結果。

```http
POST /api/v1/device/commands/{command_id}/ack
Authorization: Bearer aqk_...
Content-Type: application/json

{"success": false, "result": {"reason": "high-water interlock"}}
```

已 ACK 或逾時的命令不會再次領取。網路中斷時，裝置不得將「沒有新命令」解讀成維持危險輸出。

`result.message`（或 `result.reason`）會顯示在 Dashboard 卡片的回執文字中，建議用一句人看得懂的話描述結果，例如 `{"success": true, "result": {"message": "增氧機已開啟"}}`。

伺服器接受裝置 `capabilities` 列出的命令，以及通用的 `switch`、`set`、`run`、`stop`、`sync_schedule`。Dashboard 卡片會送出以下命令：

| 命令 | 參數 | 來源 |
| --- | --- | --- |
| `switch` | `{"on": true}` 或 `{"on": false}` | 卡片內開關 |
| `feed` | `{"grams": 2.0}`；採用建議時為 `{"use_advice": true, "grams": 1.8}` | 餵食器卡片 |
| `refill` | `{}` | 餵食器卡片的「補滿」，裝置需在 `capabilities` 宣告 `refill` |

## 卡片控制與餵食器設定

裝置的 `settings`（後台「裝置」頁的 JSON）決定它在 Dashboard 上怎麼出現。

### 開關掛在數值卡片內

```json
{
  "attach_to": {"device_id": "pond-a", "metric": "do_mg_l"},
  "label": "增氧機",
  "state_metric": "switch_on"
}
```

有 `attach_to` 的裝置不會另外產生卡片，而是在目標裝置該指標的卡片內顯示一個開關。開關狀態以裝置上傳的 `state_metric`（預設 `switch_on`，大於 0 為開）為準；若有比該讀值更新、且已 ACK 的 `switch` 命令，先顯示命令要求的狀態。裝置離線時開關會停用。同一張卡片可以掛多個開關，例如冷水機與加熱器都掛在 `temp_c`。

### 餵食器

```json
{
  "feeder": {
    "capacity_g": 100,
    "portion_g": 2.0,
    "min_g": 0.1,
    "max_g": 5.0,
    "remaining_metric": "feed_remaining_g",
    "advice_metric": "feed_advice_g",
    "advisor": "DDPG"
  }
}
```

餵食器上傳 `feed_remaining_g`（剩餘飼料克數），卡片顯示百分比與剩餘可投餵次數。分級規則固定為：剩餘 ≤ 20% 容量為 `warning`；≤ 10% 容量或少於 3 次 `portion_g` 為 `danger`。若外部模型（例如 Colab 上訓練的 DDPG）透過同一裝置上傳 `feed_advice_g`，卡片會顯示「建議 X g」與「採用」按鈕，`advisor` 是顯示在建議旁的模型名稱。

### 輔助指標

`aux_metrics: ["metric_a", ...]` 列出的指標不會自己成為卡片，適合放只給程式讀的內部數值。

## Dashboard 讀取 API（公開）

| 端點 | 用途 |
| --- | --- |
| `GET /api/v1/dashboard` | 最新讀值、裝置清單、上下限、每個裝置最新一筆控制命令（`controls`） |
| `GET /api/v1/series?after_id=0&per_series=600` | 卡片走勢柱與瀏覽器預測使用的數值序列。第一次 `after_id=0` 取得每組裝置／指標最新 `per_series` 點；之後帶回應中的 `cursor`，只取新寫入的資料（包含補傳的舊時間點）。每點為 `[id, recorded_ms, value, status_code, delivery_delay_seconds]`，`status_code` 0–3 依序為 normal、warning、danger、missing |
| `GET /api/v1/history/{metric}?device_id=&hours=24&limit=2000&latest=false` | 單一指標的歷史點 |
| `GET /api/v1/export?hours=24` | ZIP，內含 `readings.csv`、`events.csv`、`commands.csv` |
| `GET /api/v1/model-forecasts/{metric}?device_id=` | 伺服器端模型（RNN、LSTM、Chronos）的預測介面，見下節 |

### 伺服器端預測介面

目前未內建模型，所有模型回報 `"state": "unavailable"`，Dashboard 會在模型選單中顯示為未連線。接上模型服務時請維持同樣的回應格式：

```json
{
  "metric": "do_mg_l",
  "device_id": "pond-a",
  "models": [{"name": "LSTM", "state": "ready"}],
  "forecasts": [
    {"model": "LSTM", "origin_at": "2026-12-07T08:00:00Z", "horizon": 1,
     "target_at": "2026-12-07T08:00:02Z", "prediction": 6.41, "lower": 6.30, "upper": 6.52,
     "available_at": "2026-12-07T08:00:00Z"}
  ]
}
```

`horizon` 是往後第幾步，`lower`／`upper` 為預測區間，可為 `null`。單一池的圖表會為每個模型畫出 `origin_at` 最新的那一組預測（依 `horizon` 排序）；`available_at` 保留給日後回測評分使用。選「全部」時不呼叫此介面。

## MQTT 相容橋接（選用）

安裝 `pip install -e ".[mqtt]"` 並設定 `AQUARIUM_MQTT_ENABLED=true`。橋接器訂閱：

- `aquarium/<device-id>/telemetry`
- `aquarium/<device-id>/event`

telemetry 可使用與 HTTP 相同的 `readings` payload（包含選用的 `event_id`），也接受扁平 numeric key 的相容格式。MQTT broker 本身仍應設定帳密、ACL 與 TLS；HTTP Bearer key 不會自動成為 MQTT 認證。

