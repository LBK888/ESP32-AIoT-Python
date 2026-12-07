"""Local tests only: fixtures never publish to a public broker or the lab DB."""
import asyncio
import ast
import importlib.util
import json
from pathlib import Path
import socket
import sys
from threading import Event, Thread
import time
from types import SimpleNamespace

import pytest
import requests

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE / "esp32")]
from mqtt_qos_client import QosPublisher
from lab_server import HardwareLab, RssiCollector, validate_sample
from lab_analysis import summarize_rssi


def sample(device="esp32-aabbccddeeff", seq=1, qos=1, rssi=-62):
    boot = "001122334455"
    return {"device_id": device, "event_id": f"{device}:{boot}:{seq}", "ts": time.time(),
            "readings": [{"metric": "wifi_rssi", "value": rssi, "unit": "dBm"}],
            "metadata": {"source": "esp32-hardware", "machine_id": device[6:],
                         "boot_id": boot, "seq": seq, "sample_ms": seq * 2000,
                         "sample_seconds": 2, "qos": qos, "run_label": "test-only",
                         "clock_synced": True, "wifi_connected": rssi is not None}}


class FragmentSocket:
    def __init__(self, incoming=b""):
        self.incoming = bytearray(incoming)
        self.sent = bytearray()

    def recv(self, size):
        if not self.incoming:
            raise OSError("test connection lost")
        data = self.incoming[:min(1, size)]
        del self.incoming[:len(data)]
        return bytes(data)

    def send(self, data):
        count = min(2, len(data))
        self.sent.extend(data[:count])
        return count

    def close(self):
        pass

    def connect(self, addr):
        pass

    def settimeout(self, timeout):
        pass


def test_qos0_does_not_wait_for_ack():
    publisher = QosPublisher("test", "unused")
    publisher.sock = wire = FragmentSocket()
    publisher.publish("test/topic", b"data", 0)
    assert wire.sent[0] == 0x30
    assert publisher.pending is None


def test_lost_puback_retries_same_packet_with_dup():
    publisher = QosPublisher("test", "unused")
    publisher.sock = FragmentSocket()
    with pytest.raises(OSError):
        publisher.publish("test/topic", b"data", 1)
    pid = publisher.pending["pid"]
    publisher.sock = wire = FragmentSocket(b"\x40\x02\x00\x01")
    publisher.publish("test/topic", b"data", 1)
    assert pid == 1 and wire.sent[0] == 0x3A
    assert publisher.pending is None
    assert publisher.retransmissions == 1


def test_lost_pubcomp_resumes_pubrel_without_republishing():
    publisher = QosPublisher("test", "unused")
    publisher.sock = FragmentSocket(b"\x50\x02\x00\x01")
    with pytest.raises(OSError):
        publisher.publish("test/topic", b"data", 2)
    assert publisher.pending["stage"] == "pubrel"
    publisher.sock = wire = FragmentSocket(b"\x70\x02\x00\x01")
    publisher.publish("test/topic", b"data", 2)
    assert wire.sent == b"\x62\x02\x00\x01"
    assert publisher.pending is None


@pytest.mark.parametrize("session_present", [False, True])
def test_reconnect_respects_broker_session_state(monkeypatch, session_present):
    publisher = QosPublisher("test", "unused")
    publisher.sock = FragmentSocket(b"\x50\x02\x00\x01")
    with pytest.raises(OSError):
        publisher.publish("test/topic", b"data", 2)
    incoming = b"\x20\x02" + bytes([int(session_present), 0])
    wire = FragmentSocket(incoming)
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a: [(2, 1, 6, "", ("127.0.0.1", 1883))])
    monkeypatch.setattr(socket, "socket", lambda *a: wire)
    assert publisher.connect() is session_present
    assert publisher.pending["stage"] == ("pubrel" if session_present else "publish")
    assert publisher.pending["payload"] == b"data"


def test_payload_is_limited_to_matching_real_rssi_identity():
    prefix = "esp32-rssi/testroom"
    body = sample()
    topic = prefix + "/" + body["device_id"] + "/telemetry"
    device, validated = validate_sample(topic, json.dumps(body).encode(), prefix)
    assert device == body["device_id"]
    assert validated["readings"][0]["value"] == -62
    body["device_id"] = "esp32-112233445566"
    with pytest.raises(ValueError, match="mismatch"):
        validate_sample(topic, json.dumps(body).encode(), prefix)


@pytest.mark.parametrize("rssi", [float("nan"), -999, True])
def test_invalid_rssi_is_rejected(rssi):
    body = sample(rssi=rssi)
    with pytest.raises(ValueError, match="RSSI"):
        validate_sample("esp32-rssi/test/esp32-aabbccddeeff/telemetry", json.dumps(body).encode(), "esp32-rssi/test")


def test_firmware_marks_failed_measurement_without_inventing_rssi(monkeypatch):
    monkeypatch.setitem(sys.modules, "network", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "machine", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "wifi_rssi_config", SimpleNamespace(
        SAMPLE_SECONDS=2, QOS=2, RUN_LABEL="far-q2"))
    spec = importlib.util.spec_from_file_location("firmware_under_test", HERE / "esp32/main.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    wlan = SimpleNamespace(isconnected=lambda: False)
    clock = SimpleNamespace(timestamp=lambda: None, anchor_epoch=None, elapsed_ms=2000)
    body = module.make_sample("esp32-aabbccddeeff", "001122334455", 1, clock, wlan,
                              {"overflow": 0, "dropped": 0, "skipped": 0}, 0)
    assert body["readings"] == [{"metric": "wifi_rssi", "value": None, "unit": "dBm", "status": "missing"}]
    assert body["ts"] is None and body["metadata"]["clock_synced"] is False


@pytest.mark.parametrize("epoch_year, offset", [(1970, 0), (2000, 946684800)])
def test_firmware_ntp_epoch_conversion(monkeypatch, epoch_year, offset):
    monkeypatch.setitem(sys.modules, "network", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "machine", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "wifi_rssi_config", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "ntptime", SimpleNamespace(settime=lambda: None))
    spec = importlib.util.spec_from_file_location("clock_under_test", HERE / "esp32/main.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.time = SimpleNamespace(ticks_ms=lambda: 100, ticks_diff=lambda a, b: a - b,
                                  gmtime=lambda _: (epoch_year,), time=lambda: 123456)
    clock = module.SampleClock()
    clock.sync()
    assert clock.timestamp() == 123456 + offset


def test_summary_separates_unreceived_slots_from_null_measurements():
    import pandas as pd
    records = []
    for seq, rssi in [(1, -50), (3, None), (4, -80)]:
        records.append({"device_id": "esp32-aabbccddeeff", "run_label": "far-q0", "boot_id": "boot",
                        "qos": 0, "seq": seq, "rssi_dbm": rssi, "clock_synced": False,
                        "recorded_at": "2026-12-07T00:00:00Z", "received_at": "2026-12-07T00:00:01Z",
                        "broker_delivery_qos": 0, "queue_overflow_total": 0, "unsent_drop_total": 1,
                        "scheduler_skipped_total": 0, "mqtt_retransmissions_total": 0})
    report = summarize_rssi(pd.DataFrame(records)).iloc[0]
    assert report.unreceived_slots_in_span == 1
    assert report.received_but_rssi_missing == 1
    assert report.delivery_pct_in_span == 75
    assert report.p95_delay_s_synced_only is None


def test_notebook_contains_clear_outputs_and_matching_embedded_sources():
    notebook = json.loads((HERE / "module12_practice_esp32_en.ipynb").read_text(encoding="utf-8"))
    for cell in notebook["cells"]:
        if cell["cell_type"] == "code":
            source = "".join(cell["source"])
            ast.parse(source)
            assert cell["outputs"] == [] and cell["execution_count"] is None
            for node in ast.walk(ast.parse(source)):
                if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "FIRMWARE_SOURCES" for t in node.targets):
                    files = ast.literal_eval(node.value)
                    assert files["main.py"] == (HERE / "esp32/main.py").read_text(encoding="utf-8")
                    assert files["mqtt_qos_client.py"] == (HERE / "esp32/mqtt_qos_client.py").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def broker():
    pytest.importorskip("amqtt")
    from amqtt.broker import Broker
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    loop = asyncio.new_event_loop()
    ready = Event()
    state = {}

    async def run():
        mqtt_broker = Broker({"listeners": {"default": {"type": "tcp", "bind": f"127.0.0.1:{port}"}},
                              "plugins": {"amqtt.plugins.authentication.AnonymousAuthPlugin":
                                          {"allow_anonymous": True}}})
        state["stop"] = asyncio.Event()
        await mqtt_broker.start()
        ready.set()
        await state["stop"].wait()
        await mqtt_broker.shutdown()

    def launch():
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(run())
        except BaseException as exc:
            state["error"] = exc
            ready.set()
        finally:
            loop.close()

    thread = Thread(target=launch, daemon=True)
    thread.start()
    assert ready.wait(10)
    if "error" in state:
        raise state["error"]
    yield port
    loop.call_soon_threadsafe(state["stop"].set)
    thread.join(timeout=10)


def wait_until(predicate, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("condition not reached")


def test_real_tcp_broker_to_http_multi_device_and_deduplication(broker):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        web_port = probe.getsockname()[1]
    lab = HardwareLab(web_port)
    publishers = []
    try:
        lab.start("127.0.0.1", broker)
        initial = requests.get(lab.base_url + "/api/v1/dashboard", timeout=5).json()
        assert initial["devices"] == [] and initial["readings"] == []
        for qos in (0, 1, 2):
            device = "esp32-aabbccddee0" + str(qos)
            body = sample(device=device, qos=qos)
            publisher = QosPublisher("test-publisher-" + str(qos), "127.0.0.1", broker)
            publishers.append(publisher)
            publisher.connect()
            publisher.publish(lab.prefix + "/" + device + "/telemetry", json.dumps(body), qos)
            if qos == 2:
                publisher.publish(lab.prefix + "/" + device + "/telemetry", json.dumps(body), qos)
        wait_until(lambda: lab.collector.snapshot()["counts"].get("stored_batches") == 3
                   and lab.collector.snapshot()["counts"].get("duplicates") == 1)
        state = lab.collector.snapshot()
        assert len(state["devices"]) == 3
        from lab_analysis import fetch_rssi
        frame = fetch_rssi(lab.base_url, state["devices"])
        assert len(frame) == 3
        assert set(frame.qos) == {0, 1, 2}
        # Record what the broker actually used on its independent delivery hop.
        # AMQTT uses the granted subscription level for these deliveries.
        assert set(frame.broker_delivery_qos) <= {0, 1, 2}
        assert frame.loc[frame.qos == 2, "broker_delivery_qos"].iloc[0] == 2
        assert all(frame.rssi_dbm == -62)
        # A dropped TCP socket preserves publisher RAM state and reconnects.
        publishers[2].close()
        assert publishers[2].connect() is True
    finally:
        for publisher in publishers:
            publisher.close()
        lab.stop()


def test_http_ack_loss_retries_one_event_id_without_duplicate_storage(broker):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        web_port = probe.getsockname()[1]
    lab = HardwareLab(web_port)
    publisher = QosPublisher("test-http-ack-loss", "127.0.0.1", broker)
    try:
        lab.start("127.0.0.1", broker)
        original_post = lab.collector.http.post
        attempts = []

        def lose_first_reply(*args, **kwargs):
            response = original_post(*args, **kwargs)
            attempts.append(kwargs["json"]["event_id"])
            if len(attempts) == 1:
                raise requests.ReadTimeout("test-only lost HTTP response after persistence")
            return response

        lab.collector.http.post = lose_first_reply
        publisher.connect()
        body = sample(qos=2)
        publisher.publish(lab.prefix + "/" + body["device_id"] + "/telemetry", json.dumps(body), 2)
        wait_until(lambda: lab.collector.snapshot()["counts"].get("duplicates") == 1)
        points = requests.get(lab.base_url + "/api/v1/history/wifi_rssi", timeout=5).json()["points"]
        assert len(points) == 1 and len(attempts) == 2 and len(set(attempts)) == 1
        assert lab.collector.snapshot()["counts"]["http_retries"] == 1
    finally:
        publisher.close()
        lab.stop()
