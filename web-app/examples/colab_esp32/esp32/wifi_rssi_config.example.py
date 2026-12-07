# Copy to wifi_rssi_config.py on the ESP32. Colab generates this file for you.
WIFI_SSID = "YOUR_WIFI_SSID"
WIFI_PASSWORD = "YOUR_WIFI_PASSWORD"
MQTT_HOST = "broker.hivemq.com"
MQTT_PORT = 1883
MQTT_USERNAME = ""
MQTT_PASSWORD = ""
TOPIC_PREFIX = "esp32-rssi/REPLACE_WITH_COLAB_ROOM"
QOS = 1                         # Real MQTT 0, 1 or 2
RUN_LABEL = "near-q1"            # Change for each distance/QoS trial; then reset
SAMPLE_SECONDS = 2
QUEUE_LIMIT = 32                 # QoS 1/2 RAM buffer; raise only if heap permits
SOCKET_TIMEOUT = 2
WIFI_RETRY_SECONDS = 15
MQTT_RETRY_SECONDS = 3
