"""Read-only reporting on ESP32 measurements. No interpolation or generated data."""
import pandas as pd
import requests


def fetch_rssi(base_url, device_ids, hours=1):
    records = []
    truncated = []
    for device_id in device_ids:
        response = requests.get(base_url + "/api/v1/history/wifi_rssi", timeout=15,
                                params={"device_id": device_id, "hours": hours,
                                        "limit": 10000, "latest": "true"})
        response.raise_for_status()
        points = response.json()["points"]
        if len(points) == 10000:
            truncated.append(device_id)
        for point in points:
            meta = point.get("metadata", {})
            if meta.get("source") != "esp32-hardware":
                continue
            records.append({"device_id": device_id, "run_label": meta["run_label"],
                            "boot_id": meta["boot_id"], "qos": meta["qos"],
                            "seq": meta["seq"], "rssi_dbm": point["value"],
                            "recorded_at": point["recorded_at"], "received_at": point["received_at"],
                            "clock_synced": meta["clock_synced"], "sample_ms": meta["sample_ms"],
                            "sample_seconds": meta["sample_seconds"],
                            "broker_delivery_qos": meta["broker_delivery_qos"],
                            "event_id": meta["event_id"],
                            **{key: meta.get(key, 0) for key in (
                                "queue_overflow_total", "unsent_drop_total", "scheduler_skipped_total",
                                "mqtt_retransmissions_total")}})
    frame = pd.DataFrame(records)
    frame.attrs["possibly_truncated_devices"] = truncated
    return frame


def summarize_rssi(frame):
    if frame.empty:
        return pd.DataFrame()
    report = []
    keys = ["device_id", "run_label", "boot_id", "qos"]
    for group, raw in frame.groupby(keys, sort=True):
        points = raw.drop_duplicates("seq").sort_values("seq")
        first, last = int(points.seq.min()), int(points.seq.max())
        expected = last - first + 1
        values = pd.to_numeric(points.rssi_dbm, errors="coerce")
        clock_ok = points.clock_synced.astype(bool)
        delay = (pd.to_datetime(points.loc[clock_ok, "received_at"], utc=True, format="ISO8601")
                 - pd.to_datetime(points.loc[clock_ok, "recorded_at"], utc=True, format="ISO8601")).dt.total_seconds()
        report.append({**dict(zip(keys, group)), "first_seq": first, "last_seq": last,
                       "received_unique_slots": len(points), "observed_slot_span": expected,
                       "unreceived_slots_in_span": expected - len(points),
                       "delivery_pct_in_span": round(100 * len(points) / expected, 2),
                       "received_but_rssi_missing": int(values.isna().sum()),
                       "mean_rssi_dbm": values.mean(), "min_rssi_dbm": values.min(),
                       "p95_delay_s_synced_only": delay.quantile(0.95) if len(delay) else None,
                       "unsynced_received": int((~clock_ok).sum()),
                       "history_duplicate_rows": len(raw) - len(points),
                       "min_broker_delivery_qos": int(points.broker_delivery_qos.min()),
                       **{key: int(points[key].max()) for key in (
                           "queue_overflow_total", "unsent_drop_total", "scheduler_skipped_total",
                           "mqtt_retransmissions_total")}})
    return pd.DataFrame(report)


def plot_rssi(frame):
    import matplotlib.pyplot as plt
    if frame.empty:
        print("No physical ESP32 measurements have arrived yet.")
        return None
    groups = list(frame.groupby(["device_id", "run_label", "boot_id", "qos"], sort=True))
    fig, axes = plt.subplots(len(groups), 1, figsize=(10, max(2.5, len(groups) * 2.4)),
                              squeeze=False, layout="constrained")
    colors = ["#1A6FB5", "#0D8F6B", "#6D3BBF"]
    for ax, (group, raw) in zip(axes[:, 0], groups):
        points = raw.drop_duplicates("seq").set_index("seq").sort_index()
        # Sequence slots without a received measurement stay NaN, so the line
        # breaks at both undelivered samples and explicit missing RSSI values.
        series = pd.to_numeric(points.rssi_dbm, errors="coerce").reindex(
            range(int(points.index.min()), int(points.index.max()) + 1))
        ax.plot(series.index, series, marker=".", markersize=3, color=colors[int(group[-1])])
        ax.axhline(-70, color="#B45309", linestyle="--", linewidth=0.8)
        ax.axhline(-80, color="#C4211C", linestyle="--", linewidth=0.8)
        ax.set(title=f"{group[0]} | {group[1]} | boot {group[2]} | QoS {group[3]}",
               xlabel="Sample slot sequence (gaps remain empty)", ylabel="RSSI (dBm)")
        ax.grid(alpha=0.2)
    return fig
