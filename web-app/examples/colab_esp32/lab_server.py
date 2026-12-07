"""Receive real ESP32 measurements; never generate or seed telemetry.

The notebook embeds this file, so it works before these examples are published.
MQTT is an outbound connection to a broker, separate from the HTTP tunnel.
"""
from collections import Counter, deque
from pathlib import Path
from queue import Empty, Full, Queue
from secrets import token_hex, token_urlsafe
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import atexit
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import time

import requests
import paho.mqtt.client as mqtt
from aquarium_app.models import TelemetryBatch


class CloudAdmin:
    def __init__(self, base_url, password):
        self.base_url, self.password = base_url, password
        self.http = requests.Session()
        self.login()

    def login(self):
        response = self.http.post(self.base_url + "/api/v1/auth/login",
                                  json={"username": "admin", "password": self.password}, timeout=10)
        response.raise_for_status()
        self.http.headers["X-CSRF-Token"] = response.json()["csrf_token"]

    def call(self, method, path, **kwargs):
        response = self.http.request(method, self.base_url + path, timeout=10, **kwargs)
        if response.status_code == 401:
            self.login()
            response = self.http.request(method, self.base_url + path, timeout=10, **kwargs)
        response.raise_for_status()
        return response.json()


def validate_sample(topic, raw, prefix):
    """Constrain this classroom receiver to the single real RSSI measurement."""
    if len(raw) > 8192:
        raise ValueError("oversized payload")
    parts = topic.split("/")
    if len(parts) != len(prefix.split("/")) + 2 or not topic.startswith(prefix + "/"):
        raise ValueError("wrong topic")
    device_id = parts[-2]
    if parts[-1] != "telemetry" or not re.fullmatch(r"esp32-[a-f0-9]{12,32}", device_id):
        raise ValueError("invalid machine ID")
    body = json.loads(raw)
    if body.get("device_id") != device_id:
        raise ValueError("topic/payload machine ID mismatch")
    meta = body.get("metadata", {})
    if meta.get("source") != "esp32-hardware" or meta.get("machine_id") != device_id[6:]:
        raise ValueError("not an RSSI hardware payload")
    seq = meta.get("seq")
    if type(seq) is not int or not 1 <= seq <= 2**53:
        raise ValueError("invalid sequence")
    boot = meta.get("boot_id", "")
    if not isinstance(boot, str) or not re.fullmatch(r"[a-f0-9]{12}", boot):
        raise ValueError("invalid boot ID")
    if body.get("event_id") != f"{device_id}:{boot}:{seq}":
        raise ValueError("invalid event ID")
    if type(meta.get("qos")) is not int or meta["qos"] not in (0, 1, 2):
        raise ValueError("invalid publish QoS")
    interval = meta.get("sample_seconds")
    if type(interval) not in (int, float) or not 0.5 <= interval <= 3600:
        raise ValueError("invalid interval")
    if type(meta.get("sample_ms")) is not int or meta["sample_ms"] < 0:
        raise ValueError("invalid monotonic sampling time")
    if not isinstance(meta.get("run_label"), str) or len(meta["run_label"]) > 64:
        raise ValueError("invalid run label")
    rows = body.get("readings")
    if not isinstance(rows, list) or len(rows) != 1:
        raise ValueError("expected one RSSI reading")
    row = rows[0]
    if row.get("metric") != "wifi_rssi" or row.get("unit") != "dBm":
        raise ValueError("expected wifi_rssi in dBm")
    value = row.get("value")
    if value is not None and (type(value) not in (int, float) or not math.isfinite(value) or not -127 <= value <= 0):
        raise ValueError("invalid RSSI")
    # Let the Web App apply configured RSSI limits; null remains a real failed
    # measurement attempt, never a fabricated signal value.
    body["readings"] = [{"metric": "wifi_rssi", "value": value, "unit": "dBm",
                         **({"status": "missing"} if value is None else {})}]
    if type(meta.get("clock_synced")) is not bool:
        raise ValueError("invalid clock flag")
    ts = body.get("ts")
    if meta["clock_synced"]:
        if type(ts) not in (float, int) or not math.isfinite(ts) or not 1704067200 <= ts <= time.time() + 300:
            raise ValueError("invalid synchronized timestamp")
    elif ts is not None:
        raise ValueError("unsynchronized sample must use ts=null")
    validated = TelemetryBatch.model_validate(body).model_dump()
    return device_id, validated


class DeviceLimitError(Exception):
    pass


class RssiCollector:
    def __init__(self, base_url, admin, prefix, host, port=1883, username="", password="",
                 max_devices=32, allowlist=(), log_path=None, inbox_limit=5000):
        self.base_url, self.admin, self.prefix = base_url, admin, prefix
        self.host, self.port = host, port
        self.max_devices, self.allowlist = max_devices, set(allowlist)
        self.keys = {}
        self.counts = Counter()
        self.notes = deque(maxlen=12)
        self.lock = Lock()
        self.ready = Event()
        self.stopping = Event()
        self.inbox = Queue(maxsize=inbox_limit)
        self.log_path = Path(log_path) if log_path else None
        self.http = requests.Session()
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                                  client_id="rssi-colab-" + token_hex(8),
                                  clean_session=False, protocol=mqtt.MQTTv311,
                                  manual_ack=True)
        if username:
            self.client.username_pw_set(username, password)
        self.client.on_connect = self._connect
        self.client.on_disconnect = self._disconnect
        self.client.on_subscribe = self._subscribed
        self.client.on_message = self._message
        self.client.reconnect_delay_set(1, 15)
        self.worker = Thread(target=self._work, daemon=True)

    def note(self, text):
        with self.lock:
            self.notes.append(time.strftime("%H:%M:%S", time.gmtime()) + " UTC " + text)

    def _connect(self, client, userdata, flags, reason_code, properties):
        if reason_code == 0:
            # Request 2 so a QoS 2 publisher is not silently capped at QoS 1.
            client.subscribe(self.prefix + "/+/telemetry", qos=2)
        else:
            self.note("Broker refused connection: " + str(reason_code))

    def _subscribed(self, client, userdata, mid, reason_codes, properties):
        if len(reason_codes) != 1 or reason_codes[0] != 2:
            self.note("Broker did not grant subscription QoS 2; choose another broker")
            return
        self.ready.set()
        self.note("Subscribed at QoS 2; waiting for physical ESP32 boards")

    def _disconnect(self, client, userdata, flags, reason_code, properties):
        self.ready.clear()
        if not self.stopping.is_set():
            self.note("Broker disconnected; Paho is reconnecting")

    def _ack(self, message):
        if message.qos:
            self.client.ack(message.mid, message.qos)

    def _message(self, client, userdata, message):
        with self.lock:
            self.counts["mqtt_received"] += 1
        if message.retain:
            with self.lock:
                self.counts["retained_rejected"] += 1
            self._ack(message)
            return
        try:
            device_id, payload = validate_sample(message.topic, message.payload, self.prefix)
            if self.allowlist and device_id not in self.allowlist:
                raise ValueError("machine ID is not in DEVICE_ALLOWLIST")
            payload["metadata"]["broker_delivery_qos"] = message.qos
            payload["metadata"]["collector_arrived_at"] = time.time()
            self.inbox.put_nowait((device_id, payload, message))
        except Full:
            # This is an application buffer loss, irrespective of MQTT QoS.
            with self.lock:
                self.counts["collector_overflow"] += 1
            self.note("Collector inbox full; a received sample was dropped")
            self._ack(message)
        except Exception as exc:
            with self.lock:
                self.counts["invalid_rejected"] += 1
            self.note("Rejected payload: " + str(exc)[:120])
            self._ack(message)

    def _provision(self, device_id):
        if device_id in self.keys:
            return self.keys[device_id]
        if len(self.keys) >= self.max_devices:
            raise DeviceLimitError("MAX_DEVICES reached; increase it before starting")
        device = {"id": device_id, "name": device_id, "kind": "wifi_rssi",
                  "location": "ESP32 RSSI Lab", "capabilities": ["telemetry"],
                  "settings": {"limits": {"wifi_rssi": {"warning_low": -70, "danger_low": -80}}}}
        self.admin.call("PUT", f"/api/v1/manage/devices/{device_id}", json=device)
        result = self.admin.call("POST", f"/api/v1/manage/devices/{device_id}/keys",
                                 json={"label": "colab-mqtt-receiver"})
        with self.lock:
            self.keys[device_id] = result["api_key"]
        self.note("Registered " + device_id)
        return result["api_key"]

    def _work(self):
        while not self.stopping.is_set():
            try:
                device_id, payload, message = self.inbox.get(timeout=0.3)
            except Empty:
                continue
            try:
                while not self.stopping.is_set():
                    try:
                        key = self._provision(device_id)
                        response = self.http.post(self.base_url + "/api/v1/device/telemetry",
                                                  json=payload, timeout=10,
                                                  headers={"Authorization": "Bearer " + key})
                        response.raise_for_status()
                        result = response.json()
                        break
                    except DeviceLimitError as exc:
                        # Device cap is a deliberate rejection; do not block all boards.
                        self.note(str(exc))
                        with self.lock:
                            self.counts["device_cap_rejected"] += 1
                        self._ack(message)
                        result = None
                        break
                    except requests.RequestException as exc:
                        with self.lock:
                            self.counts["http_retries"] += 1
                        self.note("HTTP store retry: " + type(exc).__name__)
                        self.stopping.wait(1)
                else:
                    result = None
                if result is None:
                    continue
                with self.lock:
                    self.counts["duplicates" if result.get("duplicate") else "stored_batches"] += 1
                # This ACK is on the broker->Colab hop, after Web App persistence.
                self._ack(message)
                if self.log_path:
                    entry = {"device_id": device_id, "event_id": payload["event_id"],
                             "metadata": payload["metadata"], "duplicate": bool(result.get("duplicate"))}
                    try:
                        with self.log_path.open("a", encoding="utf-8") as log:
                            log.write(json.dumps(entry) + "\n")
                    except OSError as exc:
                        self.note("Delivery log unavailable: " + type(exc).__name__)
            finally:
                self.inbox.task_done()

    def start(self, timeout=25):
        self.worker.start()
        self.client.connect_async(self.host, self.port, keepalive=60)
        self.client.loop_start()
        if not self.ready.wait(timeout):
            state = self.snapshot()
            self.stop()
            raise RuntimeError("MQTT subscription not ready. Check broker/firewall. " + str(state["notes"]))

    def snapshot(self):
        with self.lock:
            return {"broker_connected": self.ready.is_set(), "devices": sorted(self.keys),
                    "pending_http": self.inbox.unfinished_tasks, "counts": dict(self.counts),
                    "notes": list(self.notes)}

    def stop(self):
        self.stopping.set()
        self.client.disconnect()
        self.client.loop_stop()
        if self.worker.is_alive():
            self.worker.join(timeout=12)
        self.http.close()


def stop_process(process):
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


class HardwareLab:
    def __init__(self, port=8000):
        self.port = port
        self.base_url = f"http://127.0.0.1:{port}"
        self.admin_password = token_urlsafe(18)
        self.prefix = "esp32-rssi/" + token_hex(12)
        self.directory = TemporaryDirectory(prefix="module12-real-esp32-")
        self.work_dir = Path(self.directory.name)
        self.web_process = self.tunnel = self.collector = None
        self.dashboard_url = None
        self.stopped = False
        atexit.register(self.stop)

    def start(self, host, mqtt_port=1883, username="", password="", max_devices=32,
              allowlist=(), offline_seconds=10):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", self.port)) == 0:
                raise RuntimeError("Port is occupied; stop the previous lab or change PORT")
        env = {**os.environ, "AQUARIUM_DATA_DIR": str(self.work_dir / "data"),
               "AQUARIUM_ADMIN_PASSWORD": self.admin_password, "AQUARIUM_SEED_DEVICES": "0",
               "AQUARIUM_MQTT_ENABLED": "0", "AQUARIUM_HOST": "127.0.0.1",
               "AQUARIUM_PORT": str(self.port), "AQUARIUM_COOKIE_SECURE": "0"}
        try:
            with (self.work_dir / "web-app.log").open("wb") as log:
                self.web_process = subprocess.Popen([sys.executable, "-m", "aquarium_app", "serve"],
                                                    env=env, stdout=log, stderr=subprocess.STDOUT)
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                if self.web_process.poll() is not None:
                    raise RuntimeError((self.work_dir / "web-app.log").read_text(errors="replace")[-3000:])
                try:
                    health = requests.get(self.base_url + "/api/v1/health", timeout=1)
                    health.raise_for_status()
                    break
                except requests.RequestException:
                    time.sleep(0.25)
            else:
                raise RuntimeError("Web App startup timed out")
            self.admin = CloudAdmin(self.base_url, self.admin_password)
            self.admin.call("PATCH", "/api/v1/manage/settings", json={
                "dashboard_refresh_seconds": 2, "device_offline_seconds": max(10, offline_seconds)})
            self.collector = RssiCollector(self.base_url, self.admin, self.prefix, host, mqtt_port,
                                           username, password, max_devices, allowlist,
                                           self.work_dir / "delivery.jsonl")
            self.collector.start()
        except BaseException:
            self.stop()
            raise
        return self

    def open_dashboard(self):
        if self.stopped:
            raise RuntimeError("Start the lab first")
        stop_process(self.tunnel)
        self.dashboard_url = None
        executable = shutil.which("cloudflared")
        if not executable:
            import platform
            if sys.platform != "linux" or platform.machine() not in {"x86_64", "aarch64"}:
                raise RuntimeError("Install cloudflared for this OS, or open " + self.base_url)
            arch = "amd64" if platform.machine() == "x86_64" else "arm64"
            executable = str(self.work_dir / "cloudflared")
            response = requests.get("https://github.com/cloudflare/cloudflared/releases/latest/download/"
                                    + "cloudflared-linux-" + arch, timeout=60)
            response.raise_for_status()
            Path(executable).write_bytes(response.content)
            Path(executable).chmod(0o700)
        log_path = self.work_dir / "tunnel.log"
        with log_path.open("wb") as log:
            self.tunnel = subprocess.Popen([executable, "tunnel", "--url", self.base_url,
                                            "--no-autoupdate", "--protocol", "http2"],
                                           stdout=log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline and self.tunnel.poll() is None:
            match = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", log_path.read_text(errors="replace"))
            if match:
                self.dashboard_url = match.group(0)
                return self.dashboard_url
            time.sleep(0.3)
        stop_process(self.tunnel)
        raise RuntimeError("Tunnel failed. Receiver still runs; retry this cell.\n" + log_path.read_text(errors="replace")[-2000:])

    def stop(self):
        if self.stopped:
            return
        self.stopped = True
        if self.collector:
            self.collector.stop()
        stop_process(self.tunnel)
        stop_process(self.web_process)
        # Keep exported files/DB available until the runtime is reclaimed.
        # TemporaryDirectory is cleaned automatically at interpreter shutdown.
