# Colab ＋ N 台實體 ESP32：Wi-Fi RSSI／MQTT QoS 實驗

[在 Colab 開啟 notebook](https://colab.research.google.com/github/LBK888/ESP32-AIoT-Python/blob/main/web-app/examples/colab_esp32/module12_practice_esp32_en.ipynb)

這是 `module12_practice_en.ipynb` 的實體裝置版本。Colab 只啟動暫時的 Web App、SQLite、MQTT 接收端及 Dashboard HTTP tunnel，不產生、模擬、插補或回填任何感測數值。沒有實體 ESP32 時，Dashboard 保持空白。

## 快速操作

1. 在新的 Colab runtime 執行 notebook 的第 1 節。`MAX_DEVICES` 預設 32，可依實際 N 調整；取得 Dashboard 暫時網址。
2. 第 2 節選擇 `BOARD_QOS=0/1/2`、`RUN_LABEL`、採樣間隔及 RAM 佇列上限，輸入實際 Wi-Fi 帳密，下載韌體 ZIP。
3. 用 Thonny 將 ZIP 中的 `main.py`、`mqtt_qos_client.py`、`wifi_rssi_config.py` 放到**每台 ESP32 的根目錄**。同一份 ZIP 可用於全部板子；ESP32 需已安裝 MicroPython。
4. Reset 後自動連上 2.4 GHz Wi-Fi，使用 `wlan.status("rssi")` 量測真實 dBm，透過 MQTT 上傳。序列埠與 Dashboard 都使用 `esp32-<machine.unique_id() 的十六進位>` 辨識裝置。
5. 近距離、遠距離及返回近距離各觀察 60–120 秒。每個 QoS 重複測試，保持 AP、供電、採樣間隔及裝置數量一致。改板端 `wifi_rssi_config.py` 的 `QOS`／`RUN_LABEL` 後 Reset；Colab 改設定只影響下一份下載的 ZIP。
6. 等板端 `queued 0`、接收端 `pending_http=0` 再執行第 4 節的缺值報表；第 5 節下載真實資料。最後才將 `STOP_LAB=True`。

Wi-Fi 訊號值愈負愈弱；例如 −85 dBm 比 −50 dBm 弱。範例以 ≤ −70／−80 dBm 當作警告／異常教學門檻，可於裝置管理修改，並非所有無線網路的通用界線。

## 實際連線架構

```text
ESP32 × N ──原生 MQTT TCP──▶ MQTT broker ◀──Colab 主動連出的訂閱
                                              │
                                    RSSI 接收端：依 ID 自動註冊
                                              │ 本機 HTTP API + 裝置 key
                                              ▼
                                       Web App / SQLite
                                              │ Cloudflare HTTP tunnel
                                              ▼
                                         HTTPS Dashboard
```

預設使用 `broker.hivemq.com:1883`，免帳號，但為公開、未加密的測試服務。每次 Colab 實驗隨機產生 topic room，避免不同班級意外混流；room 不是驗證機制。只使用非私密的 RSSI 教學資料。此小型 ESP32 publisher 僅支援原生 MQTT TCP，沒有 TLS。可改用自己的可連線 TCP broker，兩端必須使用相同 host、port、帳密及 room；不要將僅供 HTTPS 瀏覽的 Cloudflare URL 填入 `MQTT_HOST`。

Colab 不直接開放公網 MQTT TCP listener，因此 broker 為獨立服務。Web App 自己的相容 MQTT bridge 預期裝置事先存在且訂閱 QoS 1；此 notebook 關閉該 bridge，改以專用接收端自動註冊機器 ID、訂閱 QoS 2，再呼叫 Web App 的公開文件所列裝置 API。Web App API keys 留在 Colab，不放進 ESP32 ZIP。可使用 `DEVICE_ALLOWLIST` 限制接受的機器 ID。

## QoS 與缺值的正確解讀

| QoS | 真正的 MQTT 交換 | 韌體離線策略 |
|---|---|---|
| 0 | PUBLISH，沒有 MQTT ACK | 發送失敗或離線的採樣直接丟棄，不補傳 |
| 1 | PUBLISH → PUBACK | 有上限的 RAM outbox，斷線後保留同一批次／packet ID 重試 |
| 2 | PUBLISH → PUBREC → PUBREL → PUBCOMP | 同樣有 RAM outbox，socket 重連後恢復未完成的交換 |

原課程的 `umqtt.simple` 寫法作為 Wi-Fi／JSON／MQTT 使用模式參考，但該 library 的發送端沒有 QoS 2；本例附上獨立撰寫的小型 MQTT 3.1.1 publisher，實作三種 QoS，而非沿用原 notebook 的 HTTP QoS 模擬。

MQTT 的保證適用於每一段 client–broker 交換，ESP32 收到的 ACK 來自 broker。broker→Colab 另以 QoS 2 訂閱，接收端在 Web App 儲存成功後才回應其 QoS 1／2 ACK；Web App 使用 `event_id` 防止 HTTP 或 MQTT 重送重複入庫。這不代表整條鏈永遠恰好一次：Colab/Paho、韌體佇列及 MQTT session 狀態都在 RAM；reset、runtime 結束、broker session 遺失、應用程式佇列滿載或接收端停機仍可能遺失資料。額外的離線 outbox 是韌體策略，不是 MQTT QoS 自動提供的功能。

每筆實測資料保留：機器 ID、隨機 boot ID、單調遞增的採樣槽序號、實際採樣時間（NTP 成功時）、monotonic 採樣毫秒數、QoS、run label，以及 overflow／drop／scheduler skipped／MQTT 重送計數。報表會分開列出：

- **未收到的序號**：可能是遺失、尚未補傳或被阻塞的採樣槽，不能全部稱為 Wi-Fi 封包遺失。
- **收到但 RSSI 為空**：ESP32 當時真的無法取得 RSSI，例如 Wi-Fi 完全斷線，並未虛構訊號強度。
- **延遲及補傳**：只對 NTP 成功的樣本計算延遲；NTP 失敗用到達時間，明確標記，保留序號與 monotonic 時間。
- **去重**：相同 `event_id` 的重送只儲存一次，接收端另記錄 duplicate 次數。

`delivery_pct_in_span` 僅涵蓋查詢範圍內首筆至末筆已收到序號；無法推論邊界以外、整台從未傳來的資料。報表不做插值，序號缺口與實測空值均在圖上留白。裝置計數器為 boot 累計值，不是所選歷史時間窗的精確損失數。弱 RSSI 不一定造成 MQTT 遺失，因為 Wi-Fi／TCP 已有重送機制；網際網路、共享 broker、Colab 和同步阻塞也會影響結果。

## 檔案與重建

- `module12_practice_esp32_en.ipynb`：可獨立執行的英文 Colab notebook，內嵌接收程式與 ESP32 韌體。
- `lab_server.py`：空白 Web App 啟動、自動註冊、MQTT→HTTP 接收、暫時 tunnel、停止流程。
- `lab_analysis.py`：只讀取實體資料的缺值統計與序號圖。
- `esp32/`：板端三個檔案的範本。
- `build_notebook.py`：從可審閱的 Python 原始碼重新建立 notebook，並檢查所有 code cells 語法。
- `tests/test_rssi_lab.py`：本機隔離測試；測試 fixture 不會送到公開 broker 或實驗資料庫。

本地課程資料夾另有 `ESP32_MicroPython_AIoT_Aquarium_Guide/code/ch14_wifi_rssi_lab.py`、`mqtt_qos_client.py`、`wifi_rssi_config.example.py`。重建時若找到這些檔案，會先同步到 `esp32/`；只有 GitHub checkout 時，直接使用 bundled `esp32/`。

```powershell
python web-app/examples/colab_esp32/build_notebook.py
# 測試環境需 web-app[test]、requests、paho-mqtt、pandas、matplotlib、nbformat
# 額外安裝 amqtt>=0.11,<0.12 可執行真正本機 broker 的整合測試
$env:PYTHONPATH = (Resolve-Path web-app).Path
python -m pytest web-app/examples/colab_esp32/tests -v
```

## 參考

- [MicroPython ESP32 networking](https://docs.micropython.org/en/latest/esp32/quickref.html#networking)
- [MQTT 3.1.1 規範](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html)
- [Paho Python manual ACK 與 session](https://eclipse.dev/paho/files/paho.mqtt.python/html/client.html)
- [HiveMQ 公開測試 broker](https://www.hivemq.com/mqtt/public-mqtt-broker/)
- [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
