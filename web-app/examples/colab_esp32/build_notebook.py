"""Build the standalone Colab notebook from reviewable Python source files."""
from pathlib import Path
import ast
import hashlib
import json
import shutil
import textwrap

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
WEB_APP_REF = "0ede0fc1d49c6c1b0512e588e772d3f28be325cf"
FIRMWARE = HERE / "esp32"
FIRMWARE.mkdir(exist_ok=True)
course = ROOT / "ESP32_MicroPython_AIoT_Aquarium_Guide" / "code"
for original, bundled in (("ch14_wifi_rssi_lab.py", "main.py"),
                          ("mqtt_qos_client.py", "mqtt_qos_client.py"),
                          ("wifi_rssi_config.example.py", "wifi_rssi_config.example.py")):
    if (course / original).exists():
        shutil.copy2(course / original, FIRMWARE / bundled)
    if not (FIRMWARE / bundled).exists():
        raise FileNotFoundError(FIRMWARE / bundled)

cells = []


def add(kind, source):
    source = textwrap.dedent(source).strip() + "\n"
    if kind == "code":
        ast.parse(source)
    cell = {"cell_type": kind, "metadata": {},
            "id": hashlib.sha256((str(len(cells)) + source).encode()).hexdigest()[:12],
            "source": source.splitlines(keepends=True)}
    if kind == "code":
        cell.update(execution_count=None, outputs=[])
    cells.append(cell)


add("markdown", """
# Module 12 | Real ESP32 Wi-Fi RSSI and MQTT QoS

Colab hosts a temporary **Smart Aquarium Web App** and a receiver. Every RSSI
measurement comes from a physical ESP32. There are no pond models, virtual
sensors, generated readings, random outages, lost-ACK simulations, or gap filling.
With no boards connected, the Dashboard stays empty.

```text
N physical ESP32 boards --Wi-Fi / real MQTT QoS 0, 1, 2--> MQTT broker
                                                           |
                                                    outbound subscription
                                                           v
                                                  Colab RSSI receiver
                                                           | local device HTTP API
                                                           v
                                                  Web App + SQLite in Colab
                                                           | HTTP tunnel
                                                           v
                                              temporary HTTPS Dashboard URL
```

The broker is a separate service: **Colab does not accept inbound native MQTT**
through the Dashboard's HTTP tunnel. Both ESP32 and Colab connect outward to the
same broker. The default public broker needs no account, but is shared and
unencrypted on port 1883; use it only for temporary non-private RSSI experiments.
The random topic room isolates classroom traffic by convention, not authentication.

Each board is named `esp32-<machine.unique_id() in hexadecimal>`. Use the same
firmware ZIP on all boards; no manually numbered names or device keys are needed.
The receiver creates a Web App device only after a valid measurement arrives.

**Start here:** run sections 1–3, copy the downloaded files to your ESP32 boards,
then use sections 4–6. Leave `STOP_LAB=False` so Run all keeps the server running.
The notebook and Dashboard explanations are in English; the Dashboard UI is Chinese.
""")

add("markdown", """
## 1 | Install the Web App

Use a fresh Colab Python runtime. This installs the Web App from the GitHub commit
below, even if an older Web App with the same version number was previously installed.
The notebook embeds its receiver and firmware, so it needs no local course folders.
Keep this notebook running while testing; a Colab runtime reset ends the server,
database, receiver session and temporary URL.

Set `MAX_DEVICES` to at least the number of boards in the class. An empty
`DEVICE_ALLOWLIST` accepts any valid machine ID in this run's random room. To
restrict the class, enter IDs such as `esp32-aabbccddeeff` in that list.
""")

add("code", f'''
# @title 1-1 | Installation and receiver settings
WEB_APP_REF = {WEB_APP_REF!r}
WEB_APP_DIR = ""                 # Optional local-runtime web-app folder
PORT = 8000
MAX_DEVICES = 32
DEVICE_ALLOWLIST = []
OFFLINE_SECONDS = 10
MQTT_HOST = "broker.hivemq.com"
MQTT_PORT = 1883                 # native MQTT TCP, not the Dashboard's HTTPS port
MQTT_USERNAME = ""               # public classroom broker needs no credentials
MQTT_PASSWORD = ""               # do not save private credentials in a shared notebook

import importlib
from importlib.metadata import distribution
import json
import subprocess
import sys

if "aquarium_app" in sys.modules:
    raise RuntimeError("Stop the existing lab and restart the runtime before reinstalling the Web App.")
package = WEB_APP_DIR or (
    "git+https://github.com/LBK888/ESP32-AIoT-Python.git@" + WEB_APP_REF + "#subdirectory=web-app")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--upgrade", package,
                "paho-mqtt>=2.1,<3", "requests>=2.31,<3", "pandas>=2.2,<4", "matplotlib>=3.8,<4"], check=True)
importlib.invalidate_caches()
if not WEB_APP_DIR:
    installed_from = json.loads(distribution("smart-aquarium-dashboard").read_text("direct_url.json") or "{{}}")
    if installed_from.get("vcs_info", {{}}).get("commit_id") != WEB_APP_REF:
        raise RuntimeError("Installed Git commit differs from WEB_APP_REF; restart the runtime and reinstall.")
import aquarium_app
print("Web App", aquarium_app.__version__, "installed from", WEB_APP_REF if not WEB_APP_DIR else WEB_APP_DIR)
''')

add("markdown", """
### 1-2 | Define the receiver

This cell defines the temporary server and receiver. It does not publish MQTT or
create readings. Subscription QoS is 2, so the broker-to-Colab hop can use QoS 2
when the publisher does. Received batches use the Web App's authenticated HTTP
API; device keys remain in Colab. The existing built-in MQTT bridge is disabled
because it expects pre-registered devices and subscribes at QoS 1.
""")
add("code", "# @title 1-2 | Server and physical ESP32 receiver\n" + (HERE / "lab_server.py").read_text(encoding="utf-8"))

add("code", """
# @title 1-3 | Start an empty Web App and wait for boards
if globals().get("lab") is not None and not lab.stopped:
    raise RuntimeError("A lab is already running. Stop it in section 6 first.")
if not 1 <= MAX_DEVICES <= 1000:
    raise ValueError("MAX_DEVICES must be between 1 and 1000")
lab = HardwareLab(PORT)
lab.start(MQTT_HOST, MQTT_PORT, MQTT_USERNAME, MQTT_PASSWORD,
          max_devices=MAX_DEVICES, allowlist=DEVICE_ALLOWLIST,
          offline_seconds=OFFLINE_SECONDS)
BASE_URL = lab.base_url
ADMIN_PASSWORD = lab.admin_password
print("Web App:", BASE_URL)
print("Broker:", MQTT_HOST, MQTT_PORT)
print("Room:", lab.prefix)
print("No readings are created by Colab. Waiting for physical ESP32 boards...")
print("Admin user: admin. Password is in ADMIN_PASSWORD; it is not printed.")
print(lab.collector.snapshot())
""")

add("code", """
# @title 1-4 | Open or renew the temporary Dashboard URL
from IPython.display import display, Markdown
dashboard_url = lab.open_dashboard()
display(Markdown(f"[Open the live Dashboard]({dashboard_url})"))
print("This URL is for HTTP/browser access. ESP32 uses the MQTT broker, not this URL.")
print("Renewing only this URL does not require reconfiguring the boards.")
""")

add("markdown", """
## 2 | Download firmware for N real ESP32 boards

Requirements: ESP32 running MicroPython, a 2.4 GHz Wi-Fi network with Internet
access, and Thonny (or another tool that can copy files to the board). No external
sensor or wiring is needed. USB supplies power and shows the serial log.

1. Choose `BOARD_QOS`, `RUN_LABEL` and `SAMPLE_SECONDS` below. Run the cell and
   enter the actual Wi-Fi credentials when prompted. The password is not echoed.
2. Unzip the downloaded archive. In Thonny, copy **all three files** to the root
   of every ESP32: `main.py`, `mqtt_qos_client.py`, `wifi_rssi_config.py`.
3. Press Reset. `main.py` automatically joins Wi-Fi, attempts NTP synchronization,
   connects to the broker, and uploads real `wlan.status("rssi")` values in dBm.
4. Watch the serial log for the machine ID and the Dashboard for that same name.
   More negative RSSI is weaker (for example, −85 dBm is weaker than −50 dBm).

The ZIP includes Wi-Fi credentials; keep it private. This publisher implements
native MQTT 3.1.1 QoS 0/1/2 and does not require installing `umqtt.simple`.
Broker TCP credentials are optional; this classroom client has no TLS support.
Only the random room changes when the **whole lab** is restarted, so regenerate
and recopy `wifi_rssi_config.py` after a lab restart.
""")

firmware_sources = {"main.py": (FIRMWARE / "main.py").read_text(encoding="utf-8"),
                    "mqtt_qos_client.py": (FIRMWARE / "mqtt_qos_client.py").read_text(encoding="utf-8")}
bundle_code = '''
# @title 2 | Build and download the ESP32 firmware ZIP
BOARD_QOS = 1                    # 0, 1 or 2: actual MQTT publish QoS
RUN_LABEL = "near-q1"             # short label for this distance/QoS trial
SAMPLE_SECONDS = 2
QUEUE_LIMIT = 32                 # QoS 1/2 RAM samples; increase only if board heap permits

from getpass import getpass
from zipfile import ZipFile
if lab.stopped:
    raise RuntimeError("Start the lab before generating firmware")
if BOARD_QOS not in (0, 1, 2) or not 0.5 <= SAMPLE_SECONDS <= 3600 or QUEUE_LIMIT < 1:
    raise ValueError("Invalid QoS, sample interval or queue limit")
if len(RUN_LABEL) > 64:
    raise ValueError("RUN_LABEL must be at most 64 characters")
wifi_ssid = input("ESP32 2.4 GHz Wi-Fi SSID: ").strip()
wifi_password = getpass("Wi-Fi password (hidden): ")
if not wifi_ssid:
    raise ValueError("SSID must not be empty")
settings = {
    "WIFI_SSID": wifi_ssid, "WIFI_PASSWORD": wifi_password,
    "MQTT_HOST": MQTT_HOST, "MQTT_PORT": MQTT_PORT,
    "MQTT_USERNAME": MQTT_USERNAME, "MQTT_PASSWORD": MQTT_PASSWORD,
    "TOPIC_PREFIX": lab.prefix, "QOS": BOARD_QOS, "RUN_LABEL": RUN_LABEL,
    "SAMPLE_SECONDS": SAMPLE_SECONDS, "QUEUE_LIMIT": QUEUE_LIMIT,
    "SOCKET_TIMEOUT": 2, "WIFI_RETRY_SECONDS": 15, "MQTT_RETRY_SECONDS": 3,
}
'''
bundle_code += "FIRMWARE_SOURCES = " + repr(firmware_sources) + "\n"
bundle_code += '''
bundle_dir = lab.work_dir / "esp32-files"
bundle_dir.mkdir(exist_ok=True)
for filename, source in FIRMWARE_SOURCES.items():
    (bundle_dir / filename).write_text(source, encoding="utf-8")
config_text = "# Generated for this Colab run. Keep private.\\n" + "".join(
    f"{name} = {value!r}\\n" for name, value in settings.items())
(bundle_dir / "wifi_rssi_config.py").write_text(config_text, encoding="utf-8")
bundle_path = lab.work_dir / "esp32-rssi-firmware.zip"
with ZipFile(bundle_path, "w") as archive:
    for filename in ("main.py", "mqtt_qos_client.py", "wifi_rssi_config.py"):
        archive.write(bundle_dir / filename, filename)
print("Ready:", bundle_path.name, "| QoS", BOARD_QOS, "| run", RUN_LABEL)
try:
    from google.colab import files
    files.download(str(bundle_path))
except ImportError:
    print("Local runtime ZIP:", bundle_path)
'''
add("code", bundle_code)

add("markdown", """
## 3 | Observe real connectivity and QoS

`QOS` in the **board's** `wifi_rssi_config.py` sets the real publish QoS. Changing
`BOARD_QOS` in Colab only affects the next ZIP; it does not remotely reconfigure a
running ESP32. Edit that file and reset the board between trials; give every
trial a distinct `RUN_LABEL` (for example `near-q0`, `far-q0`, `near-q1`, `far-q1`,
`near-q2`, `far-q2`). A random boot ID separates resets within the same machine ID.

| Setting | ESP32 → broker protocol | This firmware's offline policy |
|---|---|---|
| 0 | PUBLISH with no MQTT ACK | Drop failed/disconnected samples; no replay |
| 1 | PUBLISH → PUBACK | Keep a bounded RAM outbox and retry the same packet ID/event ID |
| 2 | PUBLISH → PUBREC → PUBREL → PUBCOMP | Keep the same bounded outbox and resume the interrupted exchange |

MQTT guarantees apply to a **client–broker hop**. ESP32's ACK comes from the
broker, not from the Web App. The Colab subscriber requests QoS 2 and acknowledges
its own QoS 1/2 deliveries after HTTP persistence. The Web App additionally uses
`event_id` to deduplicate repeat batches. The offline outbox is a firmware policy,
not something MQTT QoS automatically supplies. Session state, queues and the
database are temporary; resetting either side, broker state loss, buffer overflow,
or a stopped receiver can still lose data. Paho's in-memory QoS 2 state is not
durable across Colab process restarts. This is not an end-to-end exactly-once claim.

### Distance experiment

1. Keep the AP, sample interval, USB power and test duration constant. Record a
   60–120 s near-AP baseline for each QoS.
2. Move the board farther from Wi-Fi or behind a wall for the same duration, then
   bring it back. Keep N and traffic comparable when comparing trials.
3. Allow the outbox to drain (`pending_http=0` and the board log's `queued 0`) before
   comparing reports. Pending samples can appear as temporary sequence gaps.
4. Repeat each condition. Wi-Fi and TCP already retry packets; weaker RSSI does
   not guarantee MQTT loss. The shared broker, Internet path and Colab also affect
   delays. QoS 2 has more handshakes and can be slower on a weak link.

When disconnected, `wlan.status("rssi")` is unavailable: the board records a null
RSSI for that actual sample attempt. QoS 1/2 may later upload those missing
attempts. It never invents an RSSI value. Blocking DNS/NTP/socket operations may
skip sampling slots; those sequence gaps and `scheduler_skipped_total` are reported
separately from `unsent_drop_total` and `queue_overflow_total`.

The Dashboard marks a board offline after `OFFLINE_SECONDS` without arrival, and
grades RSSI as warning at ≤ −70 dBm and danger at ≤ −80 dBm (classroom thresholds,
not universal radio cutoffs). Select **Wi-Fi 訊號** in 歷史與預測, then 全部 to
compare machines. Use the notebook's sequence plot below to inspect unfilled gaps.
""")

add("code", """
# @title 3 | Receiver status (rerun to refresh; never transmits sensor data)
display(lab.collector.snapshot())
if not lab.collector.snapshot()["devices"]:
    print("No board yet. Check the ESP32 serial log, Wi-Fi, broker/port and TOPIC_PREFIX.")
""")

add("markdown", """
## 4 | Read-only missing-data report

This section reads only actual received history and leaves every missing value
empty. It groups by machine ID, trial label, boot ID and QoS. An unreceived slot
is a **candidate gap** until all queues drain. A received null RSSI means the board
attempted a sample without a usable Wi-Fi signal, and differs from a batch that
never arrived.

`delivery_pct_in_span` covers the sequence interval from the first to last
received sample **within the selected history window**. Leading/trailing losses
and boards that never sent any packet cannot be inferred from server data.
Counter totals are cumulative snapshots from the board's boot, not loss counts
restricted to the selected history window. HTTP retries and server deduplications
appear in receiver status and `delivery.jsonl`; deduplicated batches do not appear
twice in stored history. NTP-unsynchronized samples use server arrival time and
are excluded from delay statistics; their sequence and monotonic sample time
remain available. No clock-corrected values are fabricated.
""")
add("code", "# @title 4-1 | Read-only reporting functions\n" + (HERE / "lab_analysis.py").read_text(encoding="utf-8"))
add("code", """
# @title 4-2 | Refresh report and plot (safe before any board connects)
HISTORY_HOURS = 1
frame = fetch_rssi(BASE_URL, lab.collector.snapshot()["devices"], hours=HISTORY_HOURS)
summary = summarize_rssi(frame)
if frame.empty:
    print("No physical ESP32 measurements in this window. No replacement data is generated.")
else:
    display(summary)
    plot_rssi(frame)
    import matplotlib.pyplot as plt
    plt.show()
    if frame.attrs.get("possibly_truncated_devices"):
        print("History reached the 10,000-row limit for:", frame.attrs["possibly_truncated_devices"],
              "Reduce HISTORY_HOURS; this report may cover only part of the trial.")
""")

add("markdown", """
## 5 | Export before stopping

Set `DOWNLOAD_EXPORT=True` to download a ZIP of actual received measurements,
the sequence summary, the Web App's raw export and the receiver delivery log.
Keep the raw data when comparing trials. This export excludes firmware ZIPs,
Wi-Fi/broker passwords and Web App API keys. Colab storage is temporary; download
before resetting or disconnecting the runtime.
""")
add("code", """
# @title 5 | Optional export of real measurements
DOWNLOAD_EXPORT = False
if DOWNLOAD_EXPORT:
    frame = fetch_rssi(BASE_URL, lab.collector.snapshot()["devices"], hours=HISTORY_HOURS)
    summary = summarize_rssi(frame)
    export_response = requests.get(BASE_URL + "/api/v1/export", params={"hours": HISTORY_HOURS}, timeout=30)
    export_response.raise_for_status()
    export_dir = lab.work_dir / "exports"
    export_dir.mkdir(exist_ok=True)
    frame.to_csv(export_dir / "rssi_measurements.csv", index=False)
    summary.to_csv(export_dir / "sequence_summary.csv", index=False)
    (export_dir / "web-app-export.zip").write_bytes(export_response.content)
    delivery_log = lab.work_dir / "delivery.jsonl"
    if delivery_log.exists():
        shutil.copy2(delivery_log, export_dir / "delivery.jsonl")
    (export_dir / "receiver-status.json").write_text(json.dumps(lab.collector.snapshot(), indent=2), encoding="utf-8")
    export_path = lab.work_dir / "real-esp32-rssi-results.zip"
    with ZipFile(export_path, "w") as archive:
        for item in export_dir.iterdir():
            archive.write(item, item.name)
    try:
        from google.colab import files
        files.download(str(export_path))
    except ImportError:
        print("Local export:", export_path)
else:
    print("Export is off. Set DOWNLOAD_EXPORT=True when ready.")
""")

add("markdown", """
## 6 | Stop the temporary server

Leave this switch false during the experiment. When finished, export first,
stop or unplug the boards, set it true and run the cell. The Web App, receiver
and tunnel stop; temporary files remain accessible only until Colab reclaims
the runtime. Starting a new lab creates a new topic room and database.

### Troubleshooting

- **Empty Dashboard:** no readings are seeded. Check SSID/password, 2.4 GHz Wi-Fi,
  Internet access, all three ESP32 files, the serial log, current room, allowlist
  and `MAX_DEVICES`. A captive portal does not work with this firmware.
- **MQTT subscription timeout:** the broker or TCP port may be blocked by the
  network or unavailable. Choose a reachable MQTT 3.1.1 TCP broker with QoS 2
  support for both sides. The Dashboard URL cannot replace the broker hostname.
- **No public Dashboard URL:** rerun only cell 1-4. The receiver keeps running.
  A local Colab runtime can also open `BASE_URL` directly on its host computer.
- **Old code after install:** stop the lab, restart the Python runtime and rerun.
  The install uses a Git commit, rather than only comparing package version strings.
- **No timestamps / no delay score:** NTP may be blocked. Readings remain real but
  use arrival time. Fix NTP before comparing time-based delay or backfill plots.
- **Disconnect with apparently good QoS:** MQTT cannot repair a missing physical
  measurement, a reset RAM queue or a full application buffer. Check all counters;
  do not automatically call every missing slot a Wi-Fi packet loss.

### Protocol references

- [MicroPython ESP32 network API](https://docs.micropython.org/en/latest/esp32/quickref.html#networking)
- [MQTT 3.1.1 specification (QoS and reconnect state)](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html)
- [Paho Python client and manual ACK](https://eclipse.dev/paho/files/paho.mqtt.python/html/client.html)
- [Public HiveMQ broker](https://www.hivemq.com/mqtt/public-mqtt-broker/)
- [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
- [Web App device API](https://github.com/LBK888/ESP32-AIoT-Python/blob/main/web-app/docs/DEVICE_API.md)
""")
add("code", """
# @title 6 | Stop (keep False while testing)
STOP_LAB = False
if STOP_LAB and globals().get("lab") is not None:
    lab.stop()
    print("Receiver, Web App and tunnel stopped. Restarting needs a new firmware room configuration.")
elif not STOP_LAB:
    print("Lab remains active. Physical ESP32 boards can continue sending measurements.")
""")

notebook = {"cells": cells, "metadata": {
    "colab": {"name": "module12_practice_esp32_en.ipynb", "provenance": []},
    "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
    "language_info": {"name": "python", "version": "3.12"},
}, "nbformat": 4, "nbformat_minor": 5}
destination = HERE / "module12_practice_esp32_en.ipynb"
destination.write_text(json.dumps(notebook, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
print(destination)
print(len(cells), "cells; every code cell passed Python syntax validation")
