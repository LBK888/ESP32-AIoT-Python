"""Small MQTT 3.1.1 publisher for the RSSI lab (QoS 0, 1 and 2).

One in-flight message; RAM session state survives socket reconnects, not resets.
No subscriptions, retained messages, TLS, or application delivery guarantee.
Written independently against the OASIS MQTT 3.1.1 specification.
"""
import socket
import struct


def _utf8(value):
    value = value.encode() if isinstance(value, str) else value
    if len(value) > 65535:
        raise ValueError("MQTT string too long")
    return struct.pack("!H", len(value)) + value


def _packet(header, body=b""):
    length = len(body)
    encoded = bytearray([header])
    while True:
        digit = length % 128
        length //= 128
        encoded.append(digit | (128 if length else 0))
        if not length:
            return bytes(encoded) + body


class QosPublisher:
    def __init__(self, client_id, host, port=1883, user="", password="", timeout=2):
        self.client_id = client_id
        self.host, self.port = host, port
        self.user, self.password = user, password
        self.timeout = timeout
        self.sock = None
        self.pid = 0
        self.pending = None
        self.retransmissions = 0

    def _write(self, data):
        view = memoryview(data)
        while len(view):
            count = self.sock.send(view)
            if not count:
                raise OSError("MQTT socket closed while sending")
            view = view[count:]

    def _read(self, size):
        result = bytearray()
        while len(result) < size:
            chunk = self.sock.recv(size - len(result))
            if not chunk:
                raise OSError("MQTT socket closed while receiving")
            result.extend(chunk)
        return bytes(result)

    def _receive(self):
        header = self._read(1)[0]
        length, multiplier = 0, 1
        for _ in range(4):
            digit = self._read(1)[0]
            length += (digit & 127) * multiplier
            if not digit & 128:
                if length > 4096:
                    raise OSError("Unexpected oversized MQTT packet")
                return header, self._read(length)
            multiplier *= 128
        raise OSError("Invalid MQTT remaining length")

    def connect(self):
        self.close()
        addr = socket.getaddrinfo(self.host, self.port, 0, socket.SOCK_STREAM)[0]
        self.sock = socket.socket(addr[0], addr[1], addr[2])
        self.sock.settimeout(self.timeout)
        try:
            self.sock.connect(addr[-1])
            # clean_session=False allows an interrupted QoS exchange to resume.
            flags = 0xC0 if self.user else 0
            body = b"\x00\x04MQTT\x04" + bytes([flags]) + struct.pack("!H", 60)
            body += _utf8(self.client_id)
            if self.user:
                body += _utf8(self.user) + _utf8(self.password)
            self._write(_packet(0x10, body))
            header, response = self._receive()
            if header != 0x20 or len(response) != 2 or response[1] != 0:
                raise OSError("MQTT connection refused: {}".format(response))
            session_present = bool(response[0] & 1)
            if self.pending and not session_present:
                # The broker lost its state. Restart the exchange, keeping the
                # application's event_id so the Web App can still deduplicate.
                self.pending["stage"] = "publish"
                self.pending["sent"] = False
            return session_present
        except Exception:
            self.close()
            raise

    def _ack(self, expected, pid):
        while True:
            header, body = self._receive()
            if header == 0xD0 and not body:  # late PINGRESP
                continue
            if header != expected or body != struct.pack("!H", pid):
                raise OSError("Unexpected MQTT acknowledgement")
            return

    def publish(self, topic, payload, qos=0):
        if qos not in (0, 1, 2):
            raise ValueError("QoS must be 0, 1 or 2")
        topic = topic.encode() if isinstance(topic, str) else topic
        payload = payload.encode() if isinstance(payload, str) else payload
        if not topic or b"+" in topic or b"#" in topic:
            raise ValueError("Invalid publish topic")
        if qos == 0:
            if self.pending:
                raise ValueError("Finish the in-flight message first")
            self._write(_packet(0x30, _utf8(topic) + payload))
            return  # TCP write only, no broker/application acknowledgement.
        if self.pending is None:
            self.pid = self.pid % 65535 + 1
            self.pending = {"topic": topic, "payload": payload, "qos": qos,
                            "pid": self.pid, "stage": "publish", "sent": False}
        p = self.pending
        if (topic, payload, qos) != (p["topic"], p["payload"], p["qos"]):
            raise ValueError("Retry the same in-flight message before another one")
        pid = p["pid"]
        if p["stage"] == "publish":
            duplicate = p["sent"]
            self.retransmissions += int(duplicate)
            p["sent"] = True  # even a partial socket write may have reached the broker
            body = _utf8(topic) + struct.pack("!H", pid) + payload
            self._write(_packet(0x30 | (qos << 1) | (8 if duplicate else 0), body))
            self._ack(0x40 if qos == 1 else 0x50, pid)
            if qos == 1:
                self.pending = None
                return
            p["stage"] = "pubrel"
            p["sent"] = False
        self.retransmissions += int(p["sent"])
        p["sent"] = True
        # PUBREL flags are always 0010, including when retransmitted.
        self._write(_packet(0x62, struct.pack("!H", pid)))
        self._ack(0x70, pid)
        self.pending = None

    def ping(self):
        self._write(b"\xc0\x00")
        header, body = self._receive()
        if header != 0xD0 or body:
            raise OSError("Expected PINGRESP")

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            finally:
                self.sock = None
