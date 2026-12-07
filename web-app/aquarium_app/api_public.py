from __future__ import annotations

from datetime import datetime, timedelta
from io import BytesIO
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from . import __version__
from .deps import get_store
from .forecast import linear_forecast
from .store import Store, utc_now


router = APIRouter(prefix="/api/v1", tags=["public"])

# Models that a separate forecasting worker may provide (see docs/DEVICE_API.md).
SERVER_FORECAST_MODELS = ("RNN", "LSTM", "Chronos-2")


@router.get("/health")
def health(request: Request, store: Store = Depends(get_store)) -> dict[str, Any]:
    return {
        "status": "ok",
        "database": store.path.exists(),
        "version": __version__,
        "instance": getattr(request.app.state, "instance_id", None),
    }


def _health_summary(devices: list[dict[str, Any]], readings: list[dict[str, Any]]) -> dict[str, Any]:
    score = 100
    counts = {"normal": 0, "warning": 0, "danger": 0, "missing": 0}
    for reading in readings:
        state = reading["status"]
        counts[state] = counts.get(state, 0) + 1
        score -= {"normal": 0, "warning": 4, "danger": 14, "missing": 7}.get(state, 3)
    offline = sum(1 for device in devices if device["enabled"] and device["status"] != "online")
    score -= offline * 3
    score = max(0, min(100, score))
    if not readings:
        score, state, title = 100, "empty", "等待第一筆感測資料"
    elif counts["danger"]:
        state, title = "danger", "有需要立即確認的異常"
    elif counts["warning"] or counts["missing"] or offline:
        state, title = "warning", "部分數據需要留意"
    else:
        state, title = "normal", "運作穩定"
    return {"score": score, "state": state, "title": title, "counts": counts, "offline_devices": offline}


def _is_auxiliary(reading: dict[str, Any], devices: dict[str, dict[str, Any]]) -> bool:
    """Switch states and feeder advice are shown inside other cards, not graded on their own."""
    settings = (devices.get(reading["device_id"]) or {}).get("settings") or {}
    if settings.get("attach_to") and reading["metric"] == settings.get("state_metric", "switch_on"):
        return True
    feeder = settings.get("feeder")
    if isinstance(feeder, dict) and reading["metric"] == feeder.get("advice_metric", "feed_advice_g"):
        return True
    return reading["metric"] in (settings.get("aux_metrics") or [])


@router.get("/dashboard")
def dashboard(store: Store = Depends(get_store)) -> dict[str, Any]:
    store.mark_offline_devices()
    devices = store.list_devices()
    readings = store.latest_readings()
    events = store.list_events(limit=30)
    settings = store.get_settings()
    by_id = {device["id"]: device for device in devices}
    graded = [reading for reading in readings if not _is_auxiliary(reading, by_id)]
    return {
        "generated_at": utc_now().isoformat().replace("+00:00", "Z"),
        "health": _health_summary(devices, graded),
        "devices": devices,
        "readings": readings,
        "events": events,
        "limits": store.series_limits(readings, devices),
        "controls": store.latest_commands(),
        "public": bool(settings["public_dashboard"]),
        "refresh_seconds": settings["dashboard_refresh_seconds"],
        "offline_seconds": settings["device_offline_seconds"],
    }


@router.get("/series")
def series(
    after_id: int = Query(default=0, ge=0),
    per_series: int = Query(default=600, ge=1, le=2000),
    store: Store = Depends(get_store),
) -> dict[str, Any]:
    """Incremental numeric series used by the live cards, K-bars and browser forecasts."""
    return store.series_feed(after_id=after_id, per_series=per_series)


@router.get("/metrics")
def metrics(store: Store = Depends(get_store)) -> list[dict[str, Any]]:
    return store.metric_catalog()


@router.get("/history/{metric}")
def history(
    metric: str,
    hours: int = Query(default=24, ge=1, le=24 * 366 * 5),
    device_id: str | None = None,
    limit: int = Query(default=2000, ge=1, le=10000),
    latest: bool = False,
    store: Store = Depends(get_store),
) -> dict[str, Any]:
    since = utc_now() - timedelta(hours=hours)
    points = store.history(metric=metric, device_id=device_id, since=since, limit=limit, latest=latest)
    return {"metric": metric, "device_id": device_id, "hours": hours, "points": points}


@router.get("/forecast/{metric}")
def forecast(
    metric: str,
    device_id: str | None = None,
    history_hours: int = Query(default=24, ge=1, le=168),
    horizon_minutes: int = Query(default=30, ge=5, le=1440),
    store: Store = Depends(get_store),
) -> dict[str, Any]:
    points = store.history(
        metric=metric,
        device_id=device_id,
        since=utc_now() - timedelta(hours=history_hours),
        limit=5000,
    )
    return {
        "metric": metric,
        "device_id": device_id,
        **linear_forecast(points, horizon_minutes=horizon_minutes),
    }


@router.get("/model-forecasts/{metric}")
def model_forecasts(metric: str, device_id: str | None = None) -> dict[str, Any]:
    """Interface for server-side forecasting models (RNN, LSTM, Chronos-2).

    No worker is bundled yet, so every model reports state "unavailable" and no rows are
    returned. A worker should answer with the same shape; rows look like
    {"model", "origin_at", "horizon", "target_at", "prediction", "lower", "upper", "available_at"}.
    """
    return {
        "metric": metric,
        "device_id": device_id,
        "models": [{"name": name, "state": "unavailable"} for name in SERVER_FORECAST_MODELS],
        "forecasts": [],
    }


@router.get("/export")
def export_bundle(
    hours: int = Query(default=24, ge=1, le=24 * 366 * 5),
    store: Store = Depends(get_store),
) -> StreamingResponse:
    """Water-quality readings, events and control commands as a ZIP of CSV files."""
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    payload = store.export_csv_bundle(utc_now() - timedelta(hours=hours))
    return StreamingResponse(
        BytesIO(payload),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="aquarium-{stamp}-{hours}h.zip"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/devices/{device_id}")
def device_detail(device_id: str, store: Store = Depends(get_store)) -> dict[str, Any]:
    device = store.get_device(device_id)
    if not device:
        raise HTTPException(status_code=404, detail="device not found")
    latest = [item for item in store.latest_readings() if item["device_id"] == device_id]
    return {"device": device, "readings": latest, "events": store.list_events(limit=50)}


@router.get("/events")
def events(
    limit: int = Query(default=100, ge=1, le=500),
    upcoming: bool | None = None,
    store: Store = Depends(get_store),
) -> list[dict[str, Any]]:
    return store.list_events(limit=limit, upcoming=upcoming)
