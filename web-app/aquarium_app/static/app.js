"use strict";

const F = window.AquaForecast;

const appState = {
  dashboard: null,
  session: { authenticated: false, user: null, csrf_token: null },
  currentRoute: "overview",
  currentDeviceId: null,
  currentDeviceMetric: null,
  chartMetric: "",
  chartDevice: "all",
  chartHours: 24,
  horizon: 10,
  accuracyStep: "avg",
  enabledModels: new Set(["Kalman", "Holt", "ESN"]),
  serverModels: [],
  serverRows: [],
  eventFilter: "all",
  adminTab: "system",
  toastTimer: null,
  refreshTimer: null,
  series: new Map(),
  cursor: 0,
  clockOffset: 0,
  cards: new Map(),
  pending: new Map(),
  selectSignature: "",
};

const selectors = {
  toast: document.querySelector("[data-toast]"),
  connection: document.querySelector("[data-connection-state]"),
  loginDialog: document.querySelector("[data-auth-dialog]"),
  controlDialog: document.querySelector("[data-control-dialog]"),
  metricGrid: document.querySelector("[data-metric-grid]"),
  metricEmpty: document.querySelector("[data-metric-empty]"),
  chart: document.querySelector("[data-main-chart]"),
};

const statusLabel = { normal: "正常", warning: "輕度異常", danger: "異常", missing: "資料缺失", offline: "離線" };
const STATUS_FROM_CODE = ["normal", "warning", "danger", "missing"];
const SEVERITY = { neutral: -1, normal: 0, missing: 1, warning: 2, danger: 3 };
const metricLabel = {
  temp_c: "水溫", temp_demo_c: "水溫", level_pct: "水位", level_low: "低水位",
  temp_smoothed_c: "平滑水溫", temp_forecast_c: "預測水溫", level_state: "水位狀態",
  ph: "pH", ec_us_cm: "導電度", turbidity_ntu: "濁度", water_quality_score: "水質",
  brightness_pct: "燈光亮度", feed_response_score: "進食反應", dose_ml: "滴定劑量",
  heating_power_pct: "加熱功率", cooling_power_pct: "冷卻功率", do_mg_l: "溶氧",
  oxygen_risk: "缺氧風險", chlorophyll_score: "葉綠素", anomaly_score: "異常分數",
  aeration_on: "曝氣狀態", feeds_today: "今日餵食", pump_flow_ml_s: "幫浦流量",
  adc_raw: "ADC 原始值", adc_voltage_v: "ADC 電壓", adc_noise_std: "ADC 雜訊",
  data_quality_pct: "資料品質", color_clear: "Clear 通道", wifi_rssi: "Wi-Fi 訊號",
  online_nodes: "在線節點", mode: "運作模式", feed_remaining_g: "剩餘飼料",
  feed_advice_g: "建議投餵量", outbox_pending: "待傳資料", switch_on: "開關狀態",
};
const METRIC_ORDER = ["do_mg_l", "temp_c", "ph", "feed_remaining_g", "outbox_pending"];
const MODEL_COLORS = { Persistence: "#6c7976", Kalman: "#087f75", Holt: "#b45309", ESN: "#be185d", RNN: "#3d63b8", LSTM: "#7c4dbb", "Chronos-2": "#5b7f12" };
const MODEL_COLORS_DARK = { Persistence: "#a3b0ad", Kalman: "#5fd4c0", Holt: "#f0a35e", ESN: "#f283b5", RNN: "#8fb0f5", LSTM: "#c3a3f5", "Chronos-2": "#b5d86a" };
const SERIES_COLORS = ["#3d63b8", "#b45309", "#087f75", "#be185d", "#7c4dbb", "#5b7f12"];
const SERIES_COLORS_DARK = ["#8fb0f5", "#f0a35e", "#5fd4c0", "#f283b5", "#c3a3f5", "#b5d86a"];
const KBARS = 24;
const MAX_POINTS = 600;
const ARROW_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 12h14m-5-5.5L18.5 12 13 17.5" /></svg>';
const GRIP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';

// ---------------------------------------------------------------- utilities

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function formatTime(value, options = {}) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-TW", {
    month: options.short ? undefined : "2-digit", day: options.short ? undefined : "2-digit",
    hour: "2-digit", minute: "2-digit", second: options.seconds ? "2-digit" : undefined,
    hour12: false,
  }).format(date);
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds} 秒`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} 分鐘`;
  if (seconds < 129600) return `${(seconds / 3600).toFixed(1)} 小時`;
  return `${(seconds / 86400).toFixed(1)} 天`;
}

function decimalsFor(value) {
  const magnitude = Math.abs(Number(value));
  return magnitude >= 100 ? 0 : magnitude >= 10 ? 1 : 2;
}

function formatNumber(value, digits = decimalsFor(value)) {
  return Number(value).toLocaleString("zh-TW", { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

function formatValue(reading) {
  if (reading.value !== null && reading.value !== undefined) return formatNumber(reading.value);
  return reading.text_value ?? "—";
}

function label(metric) { return metricLabel[metric] || metric; }
function seriesKey(deviceId, metric) { return `${deviceId}:${metric}`; }
function nowT() { return Date.now() + appState.clockOffset; }
function isDark() { return document.body.dataset.theme === "dark"; }
function deviceMap() { return new Map((appState.dashboard?.devices || []).map((device) => [device.id, device])); }
function canControl() { return appState.session.authenticated && ["operator", "admin"].includes(appState.session.user?.role); }

function classify(value, limits) {
  if (!F.finite(value)) return "missing";
  if (!limits) return "normal";
  const below = (key) => F.finite(limits[key]) && value <= limits[key];
  const above = (key) => F.finite(limits[key]) && value >= limits[key];
  if (below("danger_low") || above("danger_high")) return "danger";
  if (below("warning_low") || above("warning_high")) return "warning";
  return "normal";
}

function limitText(limits, status, direction) {
  if (!limits) return "";
  const prefix = status === "danger" ? "danger" : "warning";
  const key = `${prefix}_${direction === "up" ? "high" : "low"}`;
  return F.finite(limits[key]) ? formatNumber(limits[key]) : "";
}

function showToast(message, tone = "info") {
  selectors.toast.textContent = message;
  selectors.toast.dataset.tone = tone;
  selectors.toast.hidden = false;
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => { selectors.toast.hidden = true; }, 3600);
}

async function api(path, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.csrf !== false && appState.session.csrf_token && options.method && options.method !== "GET") {
    headers["X-CSRF-Token"] = appState.session.csrf_token;
  }
  const response = await fetch(path, {
    method: options.method || "GET",
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.status === 401 && !path.endsWith("/login")) {
    appState.session = { authenticated: false, user: null, csrf_token: null };
    updateSessionUi();
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      detail = typeof body.detail === "string" ? body.detail : detail;
    } catch {}
    throw new Error(detail);
  }
  if (response.status === 204) return null;
  return response.json();
}

function setConnection(mode, text) {
  selectors.connection.className = `connection-chip is-${mode}`;
  selectors.connection.querySelector("span").textContent = text;
}

function cssColor(name) { return getComputedStyle(document.body).getPropertyValue(name).trim(); }
function modelColor(model) { return (isDark() ? MODEL_COLORS_DARK : MODEL_COLORS)[model] || cssColor("--accent"); }
function seriesColor(index) { const palette = isDark() ? SERIES_COLORS_DARK : SERIES_COLORS; return palette[index % palette.length]; }

// ---------------------------------------------------------------- live series

class LiveSeries {
  constructor(deviceId, metric, unit) {
    this.deviceId = deviceId; this.metric = metric; this.unit = unit;
    this.points = []; this.ids = new Set();
    this.fc = null; this.rebuild = true; this.lastPushedT = -Infinity;
    this.stepMs = null; this.stepBasis = 0; this.t0 = 0; this.scoreCache = new Map();
  }

  add(raw) {
    const lastT = this.points.length ? this.points.at(-1).t : -Infinity;
    let added = 0, backfill = false;
    for (const [id, t, value, code, delay] of raw) {
      if (this.ids.has(id)) continue;
      this.ids.add(id);
      const v = value === null || value === undefined ? null : Number(value);
      const status = STATUS_FROM_CODE[code] || "warning";
      this.points.push({ id, t, v: F.finite(v) && status !== "missing" ? v : null, s: status, d: delay || 0 });
      if (t < lastT) backfill = true;
      added += 1;
    }
    if (!added) return;
    if (backfill) {
      this.points.sort((a, b) => a.t - b.t || a.id - b.id);
      this.rebuild = true;
    }
    if (this.points.length > MAX_POINTS) {
      for (const point of this.points.splice(0, this.points.length - MAX_POINTS)) this.ids.delete(point.id);
    }
  }

  estimateStep() {
    const diffs = [];
    for (let i = Math.max(1, this.points.length - 120); i < this.points.length; i += 1) {
      const d = this.points[i].t - this.points[i - 1].t;
      if (d > 0) diffs.push(d);
    }
    diffs.sort((a, b) => a - b);
    return diffs.length ? diffs[Math.floor(diffs.length / 2)] : 60000;
  }

  decimals() {
    let digits = 0;
    for (const point of this.points.slice(-30)) {
      if (!F.finite(point.v)) continue;
      const text = String(point.v);
      digits = Math.max(digits, text.includes(".") ? text.split(".")[1].length : 0);
    }
    return Math.min(3, digits || 0);
  }

  get quantum() { return this.fc?.quantum ?? 0.01; }
  tickOf(t) { return Math.round((t - this.t0) / this.stepMs); }
  timeOf(tick) { return this.t0 + tick * this.stepMs; }

  sync(horizon) {
    if (!this.points.length) return;
    // The sampling step is estimated from few points at first; revise it until 30 points back it.
    if (this.fc && !this.rebuild && this.stepBasis < 30 && this.points.length > this.stepBasis) {
      const step = this.estimateStep();
      if (Math.abs(step - this.stepMs) > 0.25 * this.stepMs) this.rebuild = true;
      else this.stepBasis = this.points.length;
    }
    if (this.rebuild || !this.fc || this.fc.horizon !== horizon) {
      this.stepMs = this.estimateStep();
      this.stepBasis = this.points.length;
      this.t0 = this.points[0].t;
      this.fc = new F.ChannelForecaster({ decimals: this.decimals(), horizon });
      const rows = [];
      for (const point of this.points) {
        const tick = this.tickOf(point.t);
        if (rows.length && rows.at(-1).tick >= tick) continue;
        rows.push({ tick, value: point.v, at: point.t / 1000 });
      }
      this.fc.autoFit(rows);
      for (const row of rows) this.fc.push(row.tick, row.value, row.at, false);
      this.lastPushedT = this.points.at(-1).t;
      this.rebuild = false;
      this.scoreCache.clear();
      return;
    }
    let start = this.points.length;
    while (start > 0 && this.points[start - 1].t > this.lastPushedT) start -= 1;
    for (let i = start; i < this.points.length; i += 1) {
      const point = this.points[i];
      this.fc.push(this.tickOf(point.t), point.v, point.t / 1000);
    }
    if (start < this.points.length) { this.lastPushedT = this.points.at(-1).t; this.scoreCache.clear(); }
  }

  actual() {
    const map = new Map();
    for (const row of this.fc?.rows || []) if (F.finite(row.value)) map.set(row.tick, row.value);
    return map;
  }

  scores(h = "avg", common = false) {
    if (!this.fc) return [];
    const key = `${h}:${common}`;
    if (!this.scoreCache.has(key)) {
      this.scoreCache.set(key, F.scoreForecasts(this.fc.log, this.actual(), { h, H: this.fc.horizon, common }));
    }
    return this.scoreCache.get(key);
  }

  bestModel() {
    if (!this.fc) return null;
    const enough = 3 * this.fc.horizon;
    const scored = this.scores("avg").filter((row) => row.n >= enough && this.fc.latest(row.model));
    // Rank by skill, which compares each model with Persistence on the same forecasts. Raw MAE
    // would favour a model that started later and so skipped harder stretches of the series.
    const rank = (row) => (row.model === "Persistence" ? 0 : row.skill ?? -Infinity);
    if (scored.length) return scored.reduce((best, row) => (rank(row) > rank(best) ? row : best)).model;
    for (const model of ["Holt", "Kalman", "Persistence"]) if (this.fc.latest(model)) return model;
    return null;
  }

  forecast(model) {
    const entry = this.fc?.latest(model);
    if (!entry) return null;
    return {
      model,
      points: entry.mean.map((mean, i) => ({
        t: this.timeOf(entry.origin + i + 1), mean,
        lower: entry.lower?.[i] ?? null, upper: entry.upper?.[i] ?? null,
      })),
    };
  }

  lastValid() {
    for (let i = this.points.length - 1; i >= 0; i -= 1) if (F.finite(this.points[i].v)) return this.points[i];
    return null;
  }
}

function applyFeed(feed) {
  for (const item of feed.series) {
    const key = seriesKey(item.device_id, item.metric);
    if (!appState.series.has(key)) appState.series.set(key, new LiveSeries(item.device_id, item.metric, item.unit));
    appState.series.get(key).add(item.points);
  }
  appState.cursor = Math.max(appState.cursor, feed.cursor || 0);
}

// Direction and tone of the arrow after a card value: where the best model expects the value
// to be after `horizon` samples, and the worst status it passes on the way.
function trendOf(series, limits) {
  if (!series?.fc) return null;
  const model = series.bestModel();
  const forecast = model ? series.forecast(model) : null;
  const last = series.lastValid();
  if (!forecast || !last) return null;
  const recent = series.points.filter((p) => F.finite(p.v)).slice(-60).map((p) => p.v);
  let sumSq = 0;
  for (let i = 1; i < recent.length; i += 1) sumSq += (recent[i] - recent[i - 1]) ** 2;
  const sdDiff = Math.sqrt(sumSq / Math.max(1, recent.length - 1));
  const steps = forecast.points.length;
  const end = forecast.points.at(-1).mean;
  const threshold = Math.max(sdDiff * Math.sqrt(steps), series.quantum * 2, Math.abs(last.v) * 0.002);
  const delta = end - last.v;
  const dir = delta > threshold ? "up" : delta < -threshold ? "down" : "flat";
  let status = limits ? "normal" : "neutral", step = null;
  const now = limits ? classify(last.v, limits) : "neutral";
  const endStatus = limits ? classify(end, limits) : "neutral";
  if (limits) {
    forecast.points.forEach((point, index) => {
      const state = classify(point.mean, limits);
      if (SEVERITY[state] > SEVERITY[status]) status = state;
      if (state !== "normal" && step === null) step = index + 1;
    });
  }
  return { dir, status, now, endStatus, model, end, steps, step, stepMs: series.stepMs, current: last.v };
}

function niceDuration(ms) {
  const options = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
  for (const seconds of options) if (seconds * 1000 >= ms) return seconds * 1000;
  return Math.ceil(ms / 86400000) * 86400000;
}

// 24 time buckets; each bar spans the first and last value of its bucket (a candlestick body
// without wicks) and takes the worst status inside it. Empty buckets after the last sample of
// an offline device, or inside a gap, are drawn as hollow rings.
function kbarData(series, now, offline) {
  const bucket = niceDuration((series.stepMs || series.estimateStep()) * 10);
  const end = Math.ceil(now / bucket) * bucket;
  const start = end - KBARS * bucket;
  const bars = Array.from({ length: KBARS }, (_, i) => ({ from: start + i * bucket, points: [] }));
  for (const point of series.points) {
    if (point.t < start || point.t >= end) continue;
    bars[Math.floor((point.t - start) / bucket)].points.push(point);
  }
  const firstT = series.points[0]?.t ?? Infinity;
  const lastT = series.points.at(-1)?.t ?? -Infinity;
  let min = Infinity, max = -Infinity;
  for (const bar of bars) {
    const values = bar.points.filter((p) => F.finite(p.v));
    if (values.length) {
      bar.kind = "bar"; bar.open = values[0].v; bar.close = values.at(-1).v;
      bar.status = bar.points.reduce((worst, p) => (SEVERITY[p.s] > SEVERITY[worst] ? p.s : worst), "normal");
      min = Math.min(min, bar.open, bar.close); max = Math.max(max, bar.open, bar.close);
    } else if (bar.points.length) bar.kind = "missing";
    else if (offline && bar.from + bucket > lastT && bar.from <= now) bar.kind = "offline";
    else if (bar.from > firstT && bar.from + bucket < lastT) bar.kind = "gap";
    else bar.kind = "none";
  }
  return { bars, min, max, bucket };
}

// ---------------------------------------------------------------- dashboard refresh

async function refreshDashboard({ quiet = false } = {}) {
  try {
    const [dashboard, feed] = await Promise.all([
      api("/api/v1/dashboard", { csrf: false }),
      api(`/api/v1/series?after_id=${appState.cursor}`, { csrf: false }),
    ]);
    applyFeed(feed);
    let more = feed.more, rounds = 0;
    while (more && rounds < 5) {
      const next = await api(`/api/v1/series?after_id=${appState.cursor}`, { csrf: false });
      applyFeed(next); more = next.more; rounds += 1;
    }
    appState.clockOffset = Date.parse(dashboard.generated_at) - Date.now();
    appState.dashboard = dashboard;
    for (const series of appState.series.values()) series.sync(appState.horizon);
    renderDashboard();
    renderDeviceList();
    renderEvents();
    if (appState.currentRoute === "devices" && appState.currentDeviceId) drawDeviceChart();
    setConnection("online", "服務在線");
  } catch (error) {
    setConnection("error", "連線失敗");
    if (!quiet) showToast(`無法載入 Dashboard：${error.message}`, "danger");
  }
}

function scheduleRefresh() {
  clearTimeout(appState.refreshTimer);
  const seconds = Math.max(2, appState.dashboard?.refresh_seconds || 15);
  appState.refreshTimer = setTimeout(async () => {
    await refreshDashboard({ quiet: true });
    scheduleRefresh();
  }, seconds * 1000);
}

function renderDashboard() {
  const data = appState.dashboard;
  if (!data) return;
  document.querySelector("[data-health-title]").textContent = data.health.title;
  document.querySelector("[data-health-score]").textContent = data.health.state === "empty" ? "—" : data.health.score;
  document.querySelector(".health-score").dataset.healthState = data.health.state;
  const count = data.health.counts;
  const offline = data.health.offline_devices;
  document.querySelector("[data-health-detail]").textContent = data.health.state === "empty"
    ? "裝置上傳數值後，會顯示在下方卡片。"
    : `${count.normal} 項正常、${count.warning} 項輕度異常、${count.danger} 項異常${count.missing ? `、${count.missing} 項缺失` : ""}${offline ? `；${offline} 個節點離線` : ""}。`;
  const enabled = data.devices.filter((item) => item.enabled);
  const online = enabled.filter((item) => item.status === "online").length;
  document.querySelector("[data-node-count]").textContent = `${online} / ${enabled.length} 在線`;
  document.querySelector("[data-updated-at]").textContent = formatTime(data.generated_at, { seconds: true, short: true });
  renderMetricCards();
  populateChartSelectors();
  renderChartPanel();
  renderDashboardEvents();
}

// ---------------------------------------------------------------- cards

function isAuxiliary(reading, device) {
  const settings = device?.settings || {};
  if (settings.attach_to && reading.metric === (settings.state_metric || "switch_on")) return true;
  if (settings.feeder && reading.metric === (settings.feeder.advice_metric || "feed_advice_g")) return true;
  return (settings.aux_metrics || []).includes(reading.metric);
}

function feederConfig(device, metric) {
  const feeder = device?.settings?.feeder;
  if (!feeder || metric !== (feeder.remaining_metric || "feed_remaining_g")) return null;
  return { capacity: Number(feeder.capacity_g) || 0, portion: Number(feeder.portion_g) || 1,
    min: Number(feeder.min_g) || 0.1, max: Number(feeder.max_g) || 5,
    adviceMetric: feeder.advice_metric || "feed_advice_g", advisor: feeder.advisor || "" };
}

function actuatorsFor(deviceId, metric) {
  return (appState.dashboard?.devices || []).filter((device) => {
    const target = device.settings?.attach_to;
    return target && target.device_id === deviceId && target.metric === metric;
  });
}

function metricRank(metric) { const index = METRIC_ORDER.indexOf(metric); return index < 0 ? METRIC_ORDER.length : index; }

function cardItems() {
  const data = appState.dashboard;
  const devices = deviceMap();
  const deviceOrder = new Map((data?.devices || []).map((device, index) => [device.id, index]));
  return (data?.readings || [])
    .filter((reading) => devices.has(reading.device_id) && !isAuxiliary(reading, devices.get(reading.device_id)))
    .map((reading) => {
      const device = devices.get(reading.device_id);
      return { key: seriesKey(reading.device_id, reading.metric), reading, device,
        feeder: feederConfig(device, reading.metric), actuators: actuatorsFor(reading.device_id, reading.metric) };
    })
    .sort((a, b) => metricRank(a.reading.metric) - metricRank(b.reading.metric)
      || String(a.device.location).localeCompare(String(b.device.location), "zh-Hant")
      || (deviceOrder.get(a.device.id) ?? 0) - (deviceOrder.get(b.device.id) ?? 0));
}

function cardLayout() {
  try { return JSON.parse(localStorage.getItem("aquarium-card-layout-v2")) || {}; } catch { return {}; }
}

function saveCardLayout() {
  const cards = [...selectors.metricGrid.querySelectorAll(".metric-card")];
  const layout = { order: cards.map((card) => card.dataset.key), hidden: cards.filter((card) => card.hidden).map((card) => card.dataset.key) };
  try { localStorage.setItem("aquarium-card-layout-v2", JSON.stringify(layout)); } catch {}
  updateRestoreCards();
}

function renderMetricCards() {
  const items = cardItems();
  const grid = selectors.metricGrid;
  if (!items.length) {
    for (const card of appState.cards.values()) card.remove();
    appState.cards.clear();
    grid.replaceChildren(selectors.metricEmpty);
    updateRestoreCards();
    return;
  }
  selectors.metricEmpty.remove();
  const wanted = new Set(items.map((item) => item.key));
  for (const [key, card] of appState.cards) if (!wanted.has(key)) { card.remove(); appState.cards.delete(key); }
  const layout = cardLayout();
  const hidden = new Set(layout.hidden || []);
  let created = false;
  for (const item of items) {
    let card = appState.cards.get(item.key);
    if (!card) {
      card = createCard(item);
      card.hidden = hidden.has(item.key);
      appState.cards.set(item.key, card);
      created = true;
    }
    updateCard(card, item);
  }
  if (created) {
    const saved = new Map((layout.order || []).map((key, index) => [key, index]));
    const fallback = new Map(items.map((item, index) => [item.key, 1000 + index]));
    [...wanted].sort((a, b) => (saved.get(a) ?? fallback.get(a)) - (saved.get(b) ?? fallback.get(b)))
      .forEach((key) => grid.append(appState.cards.get(key)));
  }
  updateRestoreCards();
}

function createCard(item) {
  const card = document.createElement("article");
  card.className = "metric-card";
  card.dataset.key = item.key;
  card.innerHTML = `
    <header class="card-head">
      <button class="drag-handle" type="button" aria-label="拖曳或使用方向鍵重新排序">${GRIP_SVG}</button>
      <button class="card-title" type="button" data-open></button>
      <span class="metric-state" data-state></span>
      <button class="metric-dismiss" type="button" aria-label="隱藏圖卡">×</button>
    </header>
    <button class="card-value" type="button" data-open>
      <strong data-value>—</strong><small data-unit></small><span class="trend" data-trend hidden>${ARROW_SVG}</span>
    </button>
    <div class="kbars" data-kbars aria-hidden="true">${"<i></i>".repeat(KBARS)}</div>
    ${item.feeder ? `
    <div class="feeder-box" data-feeder>
      <p class="feeder-meta"><span data-feed-meta></span><span data-feed-advice></span></p>
      <div class="feeder-actions">
        <label class="grams"><input type="number" inputmode="decimal" data-feed-grams aria-label="投餵克數" /><span>g</span></label>
        <button class="chip-button" type="button" data-feed>投餵</button>
        <button class="chip-button" type="button" data-feed-model>採用建議</button>
        ${item.device.capabilities.includes("refill") ? '<button class="chip-button" type="button" data-refill>補滿</button>' : ""}
      </div>
      <p class="card-ack" data-feed-ack></p>
    </div>` : ""}
    <div class="card-switches" data-switches></div>
    <footer class="metric-foot"><span data-device></span><span data-time></span></footer>`;
  const { device, reading } = item;
  card.querySelectorAll("[data-open]").forEach((button) => button.addEventListener("click", () => openDevice(device.id, reading.metric)));
  card.querySelector(".metric-dismiss").addEventListener("click", () => { card.hidden = true; saveCardLayout(); });
  if (item.feeder) {
    const input = card.querySelector("[data-feed-grams]");
    Object.assign(input, { min: item.feeder.min, max: item.feeder.max, step: 0.1, value: item.feeder.portion });
    card.querySelector("[data-feed]").addEventListener("click", () => {
      if (!input.reportValidity() || !input.value) return;
      sendDeviceCommand(device.id, "feed", { grams: Number(input.value) }, `${device.name} 投餵 ${input.value} g`);
    });
    card.querySelector("[data-feed-model]").addEventListener("click", () => {
      const advice = card.dataset.advice;
      if (advice) sendDeviceCommand(device.id, "feed", { use_advice: true, grams: Number(advice) }, `${device.name} 採用建議 ${advice} g`);
    });
    card.querySelector("[data-refill]")?.addEventListener("click", () => sendDeviceCommand(device.id, "refill", {}, `${device.name} 補充飼料`));
  }
  enableCardReorder(card);
  return card;
}

function updateCard(card, item) {
  const { reading, device, feeder } = item;
  const offline = device.status !== "online";
  const series = appState.series.get(item.key);
  const limits = appState.dashboard.limits?.[item.key] || null;
  card.dataset.status = reading.status;
  card.classList.toggle("is-offline", offline);
  card.querySelector(".card-title").textContent = label(reading.metric);
  const state = card.querySelector("[data-state]");
  state.textContent = offline ? "離線" : statusLabel[reading.status] || reading.status;
  state.dataset.tone = offline ? "offline" : reading.status;
  card.querySelector("[data-value]").textContent = formatValue(reading);
  const unit = card.querySelector("[data-unit]");
  unit.textContent = reading.unit || "";
  unit.hidden = !reading.unit;
  card.querySelector("[data-device]").textContent = device.name;
  card.querySelector("[data-time]").textContent = offline
    ? `最後 ${formatTime(device.last_seen_at, { short: true, seconds: true })}`
    : formatTime(reading.recorded_at, { short: true, seconds: true });

  const trend = card.querySelector("[data-trend]");
  const t = offline ? null : trendOf(series, limits);
  trend.hidden = !t;
  if (t) {
    trend.dataset.dir = t.dir;
    trend.dataset.tone = t.status;
    let where = "";
    if (limits && t.now !== "normal") where = t.endStatus === "normal" ? "，預計回到正常範圍" : `，仍在${statusLabel[t.endStatus]}範圍`;
    else if (t.step) where = `，${t.step} 步（約 ${formatDuration(t.step * t.stepMs)}）後進入${statusLabel[t.status]}範圍`;
    else if (limits) where = "，維持在正常範圍";
    const words = { up: "上升", down: "下降", flat: "持平" }[t.dir];
    const text = `${t.model} 預測未來 ${t.steps} 步${words}，約 ${formatNumber(t.end)}${reading.unit ? ` ${reading.unit}` : ""}${where}`;
    trend.title = text;
    trend.setAttribute("aria-label", text);
  }

  const bars = card.querySelector("[data-kbars]");
  if (series) updateKbars(bars, kbarData(series, nowT(), offline));
  if (feeder) updateFeeder(card, item);
  updateSwitches(card, item);
}

function updateKbars(root, data) {
  const span = data.max - data.min;
  const pad = span > 0 ? span * 0.08 : 1;
  const lo = (span > 0 ? data.min : data.min - 1) - pad, hi = (span > 0 ? data.max : data.max + 1) + pad;
  [...root.children].forEach((element, index) => {
    const bar = data.bars[index];
    element.className = bar.kind === "bar" ? `is-${bar.status}` : bar.kind === "none" ? "" : `is-${bar.kind}`;
    if (bar.kind === "bar") {
      const top = Math.max(bar.open, bar.close), bottom = Math.min(bar.open, bar.close);
      const center = (1 - ((top + bottom) / 2 - lo) / (hi - lo)) * 100;
      element.style.setProperty("--c", `${center.toFixed(1)}%`);
      element.style.setProperty("--h", `${(((top - bottom) / (hi - lo)) * 100).toFixed(1)}%`);
    } else {
      element.style.removeProperty("--c"); element.style.removeProperty("--h");
    }
  });
  root.title = `每根柱＝${formatDuration(data.bucket)}`;
}

function commandState(deviceId) {
  const command = appState.dashboard?.controls?.[deviceId] || null;
  const local = appState.pending.get(deviceId);
  let pending = command ? ["queued", "delivered"].includes(command.status) : false;
  if (local) {
    const done = command && command.id === local.id && !["queued", "delivered"].includes(command.status);
    if (done || Date.now() - local.at > 90000) appState.pending.delete(deviceId);
    else pending = true;
  }
  return { command, pending };
}

function updateSwitches(card, item) {
  const root = card.querySelector("[data-switches]");
  const signature = item.actuators.map((device) => device.id).join(",");
  if (root.dataset.signature !== signature) {
    root.dataset.signature = signature;
    root.innerHTML = item.actuators.map((device) => `
      <button class="switch" type="button" role="switch" aria-checked="false" data-actuator="${escapeHtml(device.id)}">
        <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
        <span class="switch-label"></span><span class="switch-note"></span>
      </button>`).join("");
    root.querySelectorAll("[data-actuator]").forEach((button) => button.addEventListener("click", () => {
      const device = deviceMap().get(button.dataset.actuator);
      if (!device) return;
      const on = button.getAttribute("aria-checked") !== "true";
      const name = device.settings?.label || device.name;
      sendDeviceCommand(device.id, "switch", { on }, `${name} ${on ? "開啟" : "關閉"}`);
    }));
  }
  root.hidden = !item.actuators.length;
  const readings = appState.dashboard.readings;
  for (const device of item.actuators) {
    const button = root.querySelector(`[data-actuator="${CSS.escape(device.id)}"]`);
    if (!button) continue;
    const stateMetric = device.settings?.state_metric || "switch_on";
    const reading = readings.find((r) => r.device_id === device.id && r.metric === stateMetric);
    let on = reading && F.finite(reading.value) ? reading.value > 0 : null;
    const seenAt = reading ? Date.parse(reading.recorded_at) : 0;
    const { command, pending } = commandState(device.id);
    if (command?.command === "switch" && command.status === "acknowledged" && Date.parse(command.acknowledged_at) > seenAt) {
      on = Boolean(command.parameters?.on ?? command.parameters?.enabled);
    }
    const offline = device.status !== "online";
    const failed = command && ["failed", "expired"].includes(command.status);
    button.setAttribute("aria-checked", on ? "true" : "false");
    button.classList.toggle("is-pending", pending);
    button.disabled = offline;
    button.querySelector(".switch-label").textContent = device.settings?.label || device.name;
    button.querySelector(".switch-note").textContent = offline ? "離線"
      : pending ? "傳送中…"
      : failed ? (command.message || (command.status === "expired" ? "命令逾時" : "裝置拒絕"))
      : on === null ? "—" : on ? "開" : "關";
    button.title = command?.message ? `最新回執：${command.message}` : "";
  }
}

function updateFeeder(card, item) {
  const { reading, device, feeder } = item;
  const remaining = Number(reading.value);
  const meta = [];
  if (feeder.capacity > 0 && F.finite(remaining)) meta.push(`${Math.round((remaining / feeder.capacity) * 100)}%`);
  if (feeder.portion > 0 && F.finite(remaining)) meta.push(`約可餵 ${Math.floor(remaining / feeder.portion + 1e-9)} 次`);
  card.querySelector("[data-feed-meta]").textContent = meta.join(" · ");
  const advice = appState.dashboard.readings.find((r) => r.device_id === device.id && r.metric === feeder.adviceMetric);
  const adviceOk = advice && F.finite(advice.value) && device.status === "online";
  const advisor = feeder.advisor || advice?.metadata?.model || "模型";
  card.dataset.advice = adviceOk ? Number(advice.value).toFixed(1) : "";
  card.querySelector("[data-feed-advice]").textContent = adviceOk ? `${advisor} 建議 ${Number(advice.value).toFixed(1)} g` : "尚無模型建議";
  const button = card.querySelector("[data-feed-model]");
  button.disabled = !adviceOk;
  button.textContent = adviceOk ? `採用 ${Number(advice.value).toFixed(1)} g` : "採用建議";
  const { command, pending } = commandState(device.id);
  const ack = card.querySelector("[data-feed-ack]");
  ack.textContent = pending ? "傳送中，等待裝置回執…" : command?.message ? `回執：${command.message}` : command?.status === "expired" ? "命令逾時" : "";
  ack.dataset.tone = command?.status === "failed" || command?.status === "expired" ? "warning" : "";
  card.querySelectorAll(".feeder-actions button").forEach((element) => {
    if (element !== button) element.disabled = device.status !== "online";
  });
}

async function sendDeviceCommand(deviceId, command, parameters, description) {
  if (!canControl()) {
    if (appState.session.authenticated) return showToast("需要 Operator 或 Admin 權限才能控制設備", "danger");
    return openLogin("控制設備前請先登入 Operator 帳號。");
  }
  try {
    const created = await api(`/api/v1/manage/devices/${encodeURIComponent(deviceId)}/commands`, {
      method: "POST", body: { command, parameters, expires_in_seconds: 60 },
    });
    appState.pending.set(deviceId, { id: created.id, at: Date.now() });
    showToast(`${description}：已送出，等待裝置回執`);
  } catch (error) {
    showToast(`命令送出失敗：${error.message}`, "danger");
  }
  await refreshDashboard({ quiet: true });
}

function updateRestoreCards() {
  const button = document.querySelector("[data-restore-cards]");
  const hidden = selectors.metricGrid.querySelectorAll(".metric-card[hidden]").length;
  button.hidden = hidden === 0;
  button.querySelector("strong").textContent = hidden;
}

let draggedMetricCard = null;
function enableCardReorder(card) {
  const handle = card.querySelector(".drag-handle");
  let pointerDragging = false;
  card.draggable = false;
  handle.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch" || event.pointerType === "pen") {
      event.preventDefault(); pointerDragging = true; card.classList.add("is-dragging"); handle.setPointerCapture(event.pointerId); return;
    }
    card.draggable = true;
  });
  handle.addEventListener("pointermove", (event) => {
    if (!pointerDragging) return;
    event.preventDefault();
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".metric-card");
    document.querySelectorAll(".is-drag-target").forEach((item) => item.classList.remove("is-drag-target"));
    if (!target || target === card || target.hidden) return;
    target.classList.add("is-drag-target");
    const rect = target.getBoundingClientRect();
    selectors.metricGrid.insertBefore(card, event.clientY > rect.top + rect.height / 2 ? target.nextElementSibling : target);
  });
  const finishPointer = (event) => {
    card.draggable = false;
    if (!pointerDragging) return;
    pointerDragging = false; card.classList.remove("is-dragging");
    document.querySelectorAll(".is-drag-target").forEach((item) => item.classList.remove("is-drag-target"));
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    saveCardLayout(); showToast("圖卡順序已更新");
  };
  handle.addEventListener("pointerup", finishPointer);
  handle.addEventListener("pointercancel", finishPointer);
  handle.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const cards = [...selectors.metricGrid.querySelectorAll(".metric-card:not([hidden])")];
    const index = cards.indexOf(card);
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const target = cards[index + (backward ? -1 : 1)];
    if (!target) return;
    selectors.metricGrid.insertBefore(card, backward ? target : target.nextElementSibling);
    saveCardLayout(); handle.focus(); showToast("圖卡順序已更新");
  });
  card.addEventListener("dragstart", (event) => {
    if (!card.draggable) return event.preventDefault();
    draggedMetricCard = card; card.classList.add("is-dragging"); event.dataTransfer.effectAllowed = "move";
  });
  card.addEventListener("dragover", (event) => { if (draggedMetricCard && draggedMetricCard !== card) { event.preventDefault(); card.classList.add("is-drag-target"); } });
  card.addEventListener("dragleave", () => card.classList.remove("is-drag-target"));
  card.addEventListener("drop", (event) => {
    event.preventDefault(); card.classList.remove("is-drag-target");
    if (!draggedMetricCard || draggedMetricCard === card) return;
    const rect = card.getBoundingClientRect();
    selectors.metricGrid.insertBefore(draggedMetricCard, event.clientY > rect.top + rect.height / 2 ? card.nextElementSibling : card);
  });
  card.addEventListener("dragend", () => {
    card.classList.remove("is-dragging"); card.draggable = false; draggedMetricCard = null;
    document.querySelectorAll(".is-drag-target").forEach((item) => item.classList.remove("is-drag-target"));
    saveCardLayout(); showToast("圖卡順序已更新");
  });
}

// ---------------------------------------------------------------- history + forecast chart

const charts = {
  main: { canvas: selectors.chart, history: new Map(), key: "", loadedAt: 0, token: 0 },
  device: { canvas: null, history: new Map(), key: "", loadedAt: 0, token: 0 },
};

function chartableReadings() {
  const devices = deviceMap();
  return (appState.dashboard?.readings || []).filter((reading) => devices.has(reading.device_id)
    && !isAuxiliary(reading, devices.get(reading.device_id)) && reading.value !== null);
}

function populateChartSelectors() {
  const readings = chartableReadings();
  const devices = deviceMap();
  const metrics = [...new Map(readings.map((r) => [r.metric, r.unit])).entries()]
    .sort((a, b) => metricRank(a[0]) - metricRank(b[0]));
  if (!metrics.some(([metric]) => metric === appState.chartMetric)) appState.chartMetric = metrics[0]?.[0] || "";
  const owners = readings.filter((r) => r.metric === appState.chartMetric).map((r) => devices.get(r.device_id));
  if (appState.chartDevice !== "all" && !owners.some((device) => device.id === appState.chartDevice)) appState.chartDevice = "all";
  const signature = JSON.stringify([metrics, owners.map((d) => [d.id, d.name]), appState.chartMetric, appState.chartDevice]);
  if (signature === appState.selectSignature) return;
  appState.selectSignature = signature;
  const metricSelect = document.querySelector("[data-chart-metric]");
  metricSelect.replaceChildren(...(metrics.length
    ? metrics.map(([metric, unit]) => new Option(`${label(metric)}${unit ? ` (${unit})` : ""}`, metric))
    : [new Option("尚無數據", "")]));
  metricSelect.value = appState.chartMetric;
  const deviceSelect = document.querySelector("[data-chart-device]");
  deviceSelect.replaceChildren(new Option(`全部（${owners.length}）`, "all"),
    ...owners.map((device) => new Option(device.location && device.location !== "主要魚缸" ? device.location : device.name, device.id)));
  deviceSelect.value = appState.chartDevice;
  refreshServerModels();
}

function toPoint(reading) {
  const t = Date.parse(reading.recorded_at);
  return { id: reading.id, t, v: reading.status === "missing" || reading.value === null ? null : Number(reading.value),
    s: reading.status, d: Math.max(0, (Date.parse(reading.received_at) - t) / 1000) };
}

async function loadHistory(chart, metric, deviceIds, hours, force = false) {
  const key = `${metric}|${deviceIds.join(",")}|${hours}`;
  if (!force && chart.key === key && Date.now() - chart.loadedAt < 300000) return false;
  const token = ++chart.token;
  const results = await Promise.all(deviceIds.map((id) => api(`/api/v1/history/${encodeURIComponent(metric)}?${new URLSearchParams({
    hours, device_id: id, limit: 5000, latest: true })}`, { csrf: false })));
  if (token !== chart.token) return false;
  chart.history = new Map(deviceIds.map((id, index) => [seriesKey(id, metric), results[index].points.map(toPoint)]));
  chart.key = key; chart.loadedAt = Date.now();
  return true;
}

function mergedPoints(chart, key, fromT) {
  const byId = new Map();
  for (const point of chart.history.get(key) || []) byId.set(point.id, point);
  for (const point of appState.series.get(key)?.points || []) byId.set(point.id, point);
  return [...byId.values()].filter((point) => point.t >= fromT).sort((a, b) => a.t - b.t || a.id - b.id);
}

function serverForecasts(key) {
  const groups = new Map();
  for (const row of appState.serverRows) {
    if (!F.finite(row.prediction)) continue;
    const origin = Date.parse(row.origin_at);
    const group = groups.get(row.model);
    if (!group || origin > group.origin) groups.set(row.model, { origin, rows: [row] });
    else if (origin === group.origin) group.rows.push(row);
  }
  return [...groups].filter(([model]) => appState.enabledModels.has(model)).map(([model, group]) => ({
    model, key, color: modelColor(model), band: true,
    points: group.rows.sort((a, b) => a.horizon - b.horizon).map((row) => ({
      t: Date.parse(row.target_at), mean: row.prediction, lower: row.lower ?? null, upper: row.upper ?? null,
    })),
  }));
}

function buildChartModel(chart, metric, deviceIds, hours, single) {
  const devices = deviceMap();
  const fromT = nowT() - hours * 3600000;
  const lines = [], forecasts = [];
  let step = 0, decimals = 2, unit = "";
  deviceIds.forEach((id, index) => {
    const key = seriesKey(id, metric);
    const series = appState.series.get(key);
    const device = devices.get(id);
    const points = mergedPoints(chart, key, fromT);
    if (!points.length) return;
    const offline = device?.status !== "online";
    const color = single ? null : seriesColor(index);
    lines.push({ key, label: device?.location && device.location !== "主要魚缸" ? device.location : device?.name || id, color, points, offline, series });
    if (series) { step = Math.max(step, series.stepMs || 0); decimals = series.fc ? Math.round(-Math.log10(series.fc.quantum)) : decimals; unit = series.unit; }
    if (!series?.fc || offline) return;
    if (single) {
      for (const model of F.PHONE_MODELS) {
        if (!appState.enabledModels.has(model)) continue;
        const forecast = series.forecast(model);
        if (forecast) forecasts.push({ ...forecast, key, color: modelColor(model), band: model === "Kalman" });
      }
      forecasts.push(...serverForecasts(key));
    } else {
      const model = series.bestModel();
      const forecast = model && series.forecast(model);
      if (forecast) forecasts.push({ ...forecast, key, color, band: false, label: `${lines.at(-1).label} · ${model}` });
    }
  });
  const limits = deviceIds.length ? appState.dashboard?.limits?.[seriesKey(deviceIds[0], metric)] || null : null;
  return { lines, forecasts, limits, unit, decimals: Math.max(0, decimals), step: step || 60000, horizon: appState.horizon, fromT, nowT: nowT(), single };
}

function niceStep(span) {
  const raw = span / 4, power = 10 ** Math.floor(Math.log10(raw || 1)), unit = raw / power;
  return (unit < 1.5 ? 1 : unit < 3 ? 2 : unit < 7 ? 5 : 10) * power;
}

function drawChart(canvas, model) {
  if (!canvas) return false;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const width = rect.width, height = rect.height;
  ctx.clearRect(0, 0, width, height);
  const lines = model.lines.filter((line) => line.points.some((p) => F.finite(p.v)));
  if (!lines.length) return false;
  const color = {
    text: cssColor("--text"), muted: cssColor("--muted"), rule: cssColor("--rule"), faint: cssColor("--faint"),
    normal: cssColor("--normal"), warning: cssColor("--warning"), danger: cssColor("--danger"),
    missing: cssColor("--missing"), accent: cssColor("--accent"),
  };
  const box = { x: 52, y: 22, w: width - 52 - 14, h: height - 22 - 34 };
  const hasForecast = model.forecasts.some((f) => f.points.length);
  const split = box.x + box.w * (hasForecast ? 0.74 : 1);
  const end = box.x + box.w;
  let firstT = Infinity;
  for (const line of lines) firstT = Math.min(firstT, line.points[0].t);
  const startT = Math.max(model.fromT, Math.min(firstT, model.nowT - model.step * 5));
  const span = Math.max(model.nowT - startT, 1);
  const x = (t) => box.x + Math.max(0, Math.min(1, (t - startT) / span)) * (split - box.x);
  const fx = (index, count) => split + ((index + 1) / count) * (end - split);

  let lo = Infinity, hi = -Infinity;
  for (const line of lines) for (const p of line.points) if (F.finite(p.v)) { lo = Math.min(lo, p.v); hi = Math.max(hi, p.v); }
  for (const f of model.forecasts) for (const p of f.points) if (F.finite(p.mean)) { lo = Math.min(lo, p.mean); hi = Math.max(hi, p.mean); }
  const span0 = Math.max(hi - lo, 10 ** -model.decimals * 4), lo0 = lo, hi0 = hi;
  for (const f of model.forecasts) {
    if (!f.band) continue;
    for (const p of f.points) {
      if (F.finite(p.lower)) lo = Math.min(lo, Math.max(p.lower, lo0 - span0 * 0.6));
      if (F.finite(p.upper)) hi = Math.max(hi, Math.min(p.upper, hi0 + span0 * 0.6));
    }
  }
  const limitLines = [];
  for (const [key, tone] of [["danger_low", "danger"], ["warning_low", "warning"], ["warning_high", "warning"], ["danger_high", "danger"]]) {
    const value = model.limits?.[key];
    if (!F.finite(value) || value < lo0 - span0 || value > hi0 + span0) continue;
    lo = Math.min(lo, value); hi = Math.max(hi, value);
    limitLines.push({ value, tone });
  }
  const pad = Math.max((hi - lo) * 0.08, 10 ** -model.decimals);
  lo -= pad; hi += pad;
  const y = (v) => box.y + ((hi - v) / (hi - lo)) * box.h;

  ctx.font = "12px ui-monospace, 'Cascadia Mono', monospace";
  if (hasForecast) { ctx.fillStyle = color.faint; ctx.fillRect(split, box.y, end - split, box.h); }

  const stepY = niceStep(hi - lo), digits = Math.max(0, Math.min(4, -Math.floor(Math.log10(stepY) + 1e-9)));
  ctx.lineWidth = 1; ctx.strokeStyle = color.rule; ctx.fillStyle = color.muted; ctx.textAlign = "right";
  for (let v = Math.ceil(lo / stepY) * stepY; v <= hi; v += stepY) {
    ctx.beginPath(); ctx.moveTo(box.x, y(v)); ctx.lineTo(end, y(v)); ctx.stroke();
    ctx.fillText(v.toFixed(digits), box.x - 8, y(v) + 4);
  }
  ctx.textAlign = "left";

  for (const limit of limitLines) {
    ctx.strokeStyle = color[limit.tone]; ctx.setLineDash([3, 4]); ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(box.x, y(limit.value)); ctx.lineTo(end, y(limit.value)); ctx.stroke();
    ctx.setLineDash([]);
    const text = `${limit.tone === "danger" ? "危險" : "警戒"} ${formatNumber(limit.value)}`;
    ctx.fillStyle = color[limit.tone];
    ctx.fillText(text, split - ctx.measureText(text).width - 6, y(limit.value) - 4);
  }
  ctx.setLineDash([]);

  const gapThreshold = Math.max(model.step * 3, 4000);
  const lateThreshold = Math.max((model.step / 1000) * 3, 8);
  const band = (from, to, fill, text) => {
    const x1 = x(from), x2 = x(to);
    if (x2 - x1 < 1) return;
    ctx.save(); ctx.globalAlpha = 0.18; ctx.fillStyle = fill; ctx.fillRect(x1, box.y, x2 - x1, box.h); ctx.restore();
    if (x2 - x1 > 30 && text) { ctx.fillStyle = fill; ctx.fillText(text, x1 + 4, box.y + 12); }
  };
  for (const line of lines) {
    const pts = line.points;
    for (let i = 1; i < pts.length; i += 1) if (pts[i].t - pts[i - 1].t > gapThreshold) band(pts[i - 1].t, pts[i].t, color.missing, "斷線");
    let runStart = null;
    for (let i = 0; i <= pts.length; i += 1) {
      const late = i < pts.length && pts[i].d > lateThreshold;
      if (late && runStart === null) runStart = pts[i].t;
      if (!late && runStart !== null) { band(runStart, pts[i - 1].t, color.accent, "補傳"); runStart = null; }
    }
    if (line.offline) band(pts.at(-1).t, model.nowT, color.danger, "離線");
  }

  ctx.lineCap = "round"; ctx.lineJoin = "round";
  for (const line of lines) {
    const pts = line.points;
    ctx.lineWidth = model.single ? 2.6 : 2;
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1], b = pts[i];
      if (!F.finite(a.v) || !F.finite(b.v) || b.t - a.t > gapThreshold) continue;
      ctx.strokeStyle = line.color || color[b.s] || color.warning;
      ctx.beginPath(); ctx.moveTo(x(a.t), y(a.v)); ctx.lineTo(x(b.t), y(b.v)); ctx.stroke();
    }
    if (!model.single) {
      for (const p of pts) {
        if (!F.finite(p.v) || (p.s !== "warning" && p.s !== "danger")) continue;
        ctx.fillStyle = color[p.s]; ctx.beginPath(); ctx.arc(x(p.t), y(p.v), 2.6, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  for (const f of model.forecasts) {
    const count = f.points.length;
    if (!count) continue;
    const owner = lines.find((line) => line.key === f.key);
    const last = owner?.series?.lastValid() || [...(owner?.points || [])].reverse().find((p) => F.finite(p.v));
    if (!last) continue;
    if (f.band && f.points.every((p) => F.finite(p.lower) && F.finite(p.upper))) {
      ctx.save(); ctx.globalAlpha = 0.16; ctx.fillStyle = f.color; ctx.beginPath();
      ctx.moveTo(split, y(last.v));
      f.points.forEach((p, i) => ctx.lineTo(fx(i, count), y(p.upper)));
      [...f.points].reverse().forEach((p, i) => ctx.lineTo(fx(count - 1 - i, count), y(p.lower)));
      ctx.closePath(); ctx.fill(); ctx.restore();
    }
    ctx.strokeStyle = f.color; ctx.lineWidth = 2; ctx.setLineDash([6, 5]);
    ctx.beginPath(); ctx.moveTo(Math.min(x(last.t), split), y(last.v)); ctx.lineTo(split, y(last.v));
    f.points.forEach((p, i) => ctx.lineTo(fx(i, count), y(p.mean)));
    ctx.stroke(); ctx.setLineDash([]);
  }

  ctx.strokeStyle = color.muted; ctx.lineWidth = 1; ctx.setLineDash([2, 4]);
  ctx.beginPath(); ctx.moveTo(split, box.y - 6); ctx.lineTo(split, box.y + box.h); ctx.stroke(); ctx.setLineDash([]);
  const seconds = span < 3 * 3600000;
  ctx.fillStyle = color.muted;
  ctx.fillText(formatTime(startT, { short: span < 86400000, seconds }), box.x, height - 10);
  const nowLabel = `現在 ${formatTime(model.nowT, { short: true, seconds })}`;
  const nowWidth = ctx.measureText(nowLabel).width;
  ctx.fillText(nowLabel, Math.max(box.x + 90, Math.min(split - nowWidth / 2, end - nowWidth)), height - 10);
  if (hasForecast) {
    const text = `+${model.horizon} 步`;
    ctx.fillText(text, end - ctx.measureText(text).width, box.y - 8);
  }
  return true;
}

function renderChartPanel() {
  const metric = appState.chartMetric;
  const canvas = selectors.chart;
  const empty = document.querySelector("[data-chart-empty]");
  if (!metric) { empty.hidden = false; drawChart(canvas, { lines: [], forecasts: [] }); return; }
  const owners = chartableReadings().filter((r) => r.metric === metric).map((r) => r.device_id);
  const single = appState.chartDevice !== "all";
  const deviceIds = single ? [appState.chartDevice] : owners;
  loadHistory(charts.main, metric, deviceIds, appState.chartHours)
    .then((loaded) => { if (loaded) renderChartPanel(); })
    .catch((error) => showToast(`歷史資料載入失敗：${error.message}`, "danger"));
  const model = buildChartModel(charts.main, metric, deviceIds, appState.chartHours, single);
  empty.hidden = drawChart(canvas, model);
  charts.main.model = model;
  renderLegend(model);
  renderModelToggles(single);
  renderAccuracy(model);
  renderAlertDetail(model);
}

// The page CSP (style-src 'self') blocks inline style attributes, so colour variables are
// carried in data attributes and applied through the CSSOM, which CSP allows.
function applyColorVars(root) {
  root.querySelectorAll("[data-series]").forEach((element) => element.style.setProperty("--series", element.dataset.series));
  root.querySelectorAll("[data-model-color]").forEach((element) => element.style.setProperty("--model", element.dataset.modelColor));
}

function renderLegend(model) {
  const root = document.querySelector("[data-chart-legend]");
  if (model.single) {
    root.innerHTML = '<span class="normal">正常</span><span class="warning">輕度異常</span><span class="danger">異常</span>'
      + '<span class="forecast">預測（虛線）</span><span class="band">80% 區間（Kalman）</span><span class="gap">斷線／離線</span><span class="late">補傳</span>';
  } else {
    root.innerHTML = model.lines.map((line) => `<span class="series" data-series="${line.color}">${escapeHtml(line.label)}</span>`).join("")
      + '<span class="forecast">各池最佳模型預測</span><span class="dot">● 輕度異常／異常讀值</span>';
  }
  applyColorVars(root);
}

function renderModelToggles(single) {
  const root = document.querySelector("[data-model-toggles]");
  root.hidden = !single;
  if (!single) return;
  const server = new Map(appState.serverModels.map((item) => [item.name, item.state]));
  const models = [...F.PHONE_MODELS, ...F.SERVER_MODELS];
  const signature = JSON.stringify([models.map((m) => appState.enabledModels.has(m)), [...server], isDark()]);
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.innerHTML = models.map((model) => {
    const isServer = F.SERVER_MODELS.includes(model);
    const state = server.get(model);
    const ready = !isServer || state === "ready";
    const note = isServer ? (ready ? "伺服器" : "伺服器 · 未連線") : "瀏覽器";
    return `<label class="model-chip" data-model-color="${modelColor(model)}"><input type="checkbox" data-model="${model}" ${appState.enabledModels.has(model) && ready ? "checked" : ""} ${ready ? "" : "disabled"}/><span>${model}</span><em>${note}</em></label>`;
  }).join("");
  applyColorVars(root);
  root.querySelectorAll("[data-model]").forEach((input) => input.addEventListener("change", () => {
    if (input.checked) appState.enabledModels.add(input.dataset.model); else appState.enabledModels.delete(input.dataset.model);
    root.dataset.signature = "";
    renderChartPanel();
  }));
}

function renderAccuracy(model) {
  const body = document.querySelector("[data-accuracy]");
  const stepSelect = document.querySelector("[data-accuracy-step]");
  const H = appState.horizon;
  if (stepSelect.dataset.horizon !== String(H)) {
    stepSelect.dataset.horizon = String(H);
    stepSelect.replaceChildren(new Option(`平均 1–${H}`, "avg"), ...Array.from({ length: H }, (_, i) => new Option(`${i + 1} 步`, String(i + 1))));
    if (appState.accuracyStep !== "avg" && Number(appState.accuracyStep) > H) appState.accuracyStep = "avg";
    stepSelect.value = appState.accuracyStep;
  }
  const h = appState.accuracyStep === "avg" ? "avg" : Number(appState.accuracyStep);
  const fmt = (v, digits) => (F.finite(v) ? v.toFixed(digits) : "—");
  const pct = (v) => (F.finite(v) ? `${(v * 100).toFixed(0)}%` : "—");
  const d = Math.min(4, model.decimals + 1);
  document.querySelector("[data-accuracy-first]").textContent = model.single ? "模型" : "魚池 · 最佳模型";
  let rows = [];
  if (model.single) {
    const series = model.lines[0]?.series;
    const scores = series ? series.scores(h, true) : [];
    const best = series?.bestModel();
    rows = scores.map((row) => `<tr class="${row.model === best ? "is-best" : ""}"><td><span class="swatch" data-model-color="${modelColor(row.model)}"></span>${row.model}${row.model === best ? " ★" : ""}</td><td>${row.n}</td><td>${fmt(row.mae, d)}</td><td>${fmt(row.rmse, d)}</td><td>${F.finite(row.smape) ? `${row.smape.toFixed(2)}%` : "—"}</td><td>${pct(row.skill)}</td></tr>`);
  } else {
    rows = model.lines.map((line) => {
      const best = line.series?.bestModel();
      const row = best ? line.series.scores(h).find((item) => item.model === best) : null;
      return `<tr><td><span class="swatch" data-model-color="${line.color}"></span>${escapeHtml(line.label)} · ${best || "—"}</td><td>${row?.n ?? 0}</td><td>${fmt(row?.mae, d)}</td><td>${fmt(row?.rmse, d)}</td><td>${F.finite(row?.smape) ? `${row.smape.toFixed(2)}%` : "—"}</td><td>${pct(row?.skill)}</td></tr>`;
    });
  }
  body.innerHTML = rows.join("") || '<tr><td colspan="6">資料累積中，預測抵達目標時間後才會評分。</td></tr>';
  applyColorVars(body);
  const stepText = h === "avg" ? `1–${H} 步平均` : `${h} 步`;
  const line = model.lines[0];
  const seconds = line?.series?.stepMs ? `（1 步 ≈ ${formatDuration(line.series.stepMs)}）` : "";
  document.querySelector("[data-accuracy-note]").textContent =
    `${stepText}${seconds}，以最近 ${MAX_POINTS} 筆內已到期的預測評分。Skill = 1 − MAE ÷ MAE(Persistence)，大於 0% 表示比「維持不變」準；★ 為卡片箭頭採用的模型。`;
}

function renderAlertDetail(model) {
  const root = document.querySelector("[data-alert-detail]");
  const messages = [];
  let tone = "normal";
  const unit = model.unit ? ` ${model.unit}` : "";
  for (const line of model.lines) {
    const prefix = model.single ? "" : `${line.label}：`;
    const last = line.series?.lastValid();
    if (line.offline) {
      messages.push(`${prefix}裝置離線，預測暫停（最後資料 ${formatTime(line.points.at(-1)?.t, { short: true, seconds: true })}）`);
      tone = "danger"; continue;
    }
    const limits = appState.dashboard?.limits?.[line.key] || null;
    const current = last ? classify(last.v, limits) : "missing";
    const t = trendOf(line.series, limits);
    if (limits && current !== "normal" && last) {
      messages.push(`${prefix}目前 ${formatNumber(last.v)}${unit}，已在${statusLabel[current]}範圍`);
      if (SEVERITY[current] > SEVERITY[tone]) tone = current;
    } else if (t?.step) {
      const bound = limitText(limits, t.status, t.end > t.current ? "up" : "down");
      messages.push(`${prefix}${t.model} 預測 ${t.step} 步（約 ${formatDuration(t.step * t.stepMs)}）後${t.end > t.current ? "高於" : "低於"}${t.status === "danger" ? "危險值" : "警戒值"}${bound ? ` ${bound}${unit}` : ""}`);
      if (SEVERITY[t.status] > SEVERITY[tone]) tone = t.status;
    } else if (model.single) {
      messages.push(limits ? `目前值與未來 ${appState.horizon} 步預測都在正常範圍。` : "此數據沒有設定警戒範圍，只顯示趨勢。");
    }
  }
  if (!model.single && !messages.length && model.lines.length) messages.push(`各池目前值與未來 ${appState.horizon} 步預測都在正常範圍。`);
  root.textContent = messages.join("　·　");
  root.dataset.tone = tone;
}

async function refreshServerModels() {
  if (!appState.chartMetric) return;
  try {
    const query = appState.chartDevice !== "all" ? `?device_id=${encodeURIComponent(appState.chartDevice)}` : "";
    const result = await api(`/api/v1/model-forecasts/${encodeURIComponent(appState.chartMetric)}${query}`, { csrf: false });
    appState.serverModels = result.models || [];
    appState.serverRows = appState.chartDevice !== "all" ? result.forecasts || [] : [];
  } catch {
    appState.serverModels = []; appState.serverRows = [];
  }
}

// ---------------------------------------------------------------- events

function renderEventItem(event) {
  const when = event.scheduled_for || event.occurred_at;
  return `<article class="event-item" data-severity="${escapeHtml(event.severity)}">
    <time class="event-time">${formatTime(when)}</time><div><strong>${escapeHtml(event.title)}</strong><p>${escapeHtml(event.detail || event.event_type)}</p></div>
    ${event.scheduled_for && !event.completed_at ? '<span class="tag">預定</span>' : ""}</article>`;
}
function renderDashboardEvents() {
  const root = document.querySelector("[data-dashboard-events]");
  const events = (appState.dashboard?.events || []).slice(0, 6);
  root.innerHTML = events.length ? events.map(renderEventItem).join("") : '<div class="empty-state"><strong>尚無事件</strong><span>裝置事件與預定排程會顯示在這裡。</span></div>';
}
function renderEvents() {
  const root = document.querySelector("[data-full-events]"); if (!root || !appState.dashboard) return;
  let events = appState.fullEvents || appState.dashboard.events;
  if (appState.eventFilter === "past") events = events.filter((item) => !item.scheduled_for || item.completed_at);
  if (appState.eventFilter === "upcoming") events = events.filter((item) => item.scheduled_for && !item.completed_at);
  root.innerHTML = events.length ? events.map(renderEventItem).join("") : '<div class="empty-state"><strong>沒有符合條件的事件</strong></div>';
}

// ---------------------------------------------------------------- devices page

function readingsForDevice(deviceId) {
  return (appState.dashboard?.readings || []).filter((item) => item.device_id === deviceId);
}

function renderDeviceList() {
  const root = document.querySelector("[data-device-list]");
  if (!root || !appState.dashboard) return;
  const devices = appState.dashboard.devices;
  root.innerHTML = devices.map((device) => {
    const count = readingsForDevice(device.id).length;
    const online = device.status === "online";
    return `<button class="device-list-item ${device.id === appState.currentDeviceId ? "is-active" : ""}" type="button" data-device-id="${escapeHtml(device.id)}">
      <strong>${escapeHtml(device.name)}</strong><small class="${online ? "" : "is-offline"}">${online ? "ONLINE" : "OFFLINE"}</small>
      <span>${escapeHtml(device.kind)} · ${count} 項數據</span><span>${formatTime(device.last_seen_at, { short: true, seconds: true })}</span>
    </button>`;
  }).join("");
  root.querySelectorAll("[data-device-id]").forEach((button) => button.addEventListener("click", () => openDevice(button.dataset.deviceId)));
}

async function openDevice(deviceId, preferredMetric = null) {
  appState.currentDeviceId = deviceId;
  showRoute("devices");
  renderDeviceList();
  await renderDeviceDetail(deviceId, preferredMetric);
}

async function renderDeviceDetail(deviceId, preferredMetric = null) {
  const root = document.querySelector("[data-device-detail]");
  const device = appState.dashboard?.devices.find((item) => item.id === deviceId);
  if (!device) return;
  const readings = readingsForDevice(deviceId);
  const numeric = readings.filter((reading) => reading.value !== null);
  const canCommand = canControl();
  const online = device.status === "online";
  root.innerHTML = `<header class="device-detail-header"><div><p class="section-number">${escapeHtml(device.id)}</p><h2>${escapeHtml(device.name)}</h2><p>${escapeHtml(device.location)} · ${escapeHtml(device.kind)}</p></div>
    <div class="device-status-stack"><span class="${online ? "" : "is-offline"}">${online ? "ONLINE" : "OFFLINE"}</span><span>最後回報 ${formatTime(device.last_seen_at, { seconds: true })}</span></div></header>
    <div class="detail-readings">${readings.length ? readings.map((reading) => `<div class="detail-reading" data-status="${escapeHtml(reading.status)}"><span>${escapeHtml(label(reading.metric))}</span><strong>${escapeHtml(formatValue(reading))}</strong><small>${escapeHtml(reading.unit)}${reading.unit ? " · " : ""}${statusLabel[reading.status]}</small></div>`).join("") : '<div class="empty-state"><strong>尚無數據</strong></div>'}</div>
    <section><div class="panel-heading flush"><div><p class="section-number">HISTORY + FORECAST</p><h2>詳細趨勢</h2></div><select data-device-metric>${numeric.map((reading) => `<option value="${escapeHtml(reading.metric)}">${escapeHtml(label(reading.metric))}</option>`).join("")}</select></div>
      <div class="chart-wrap flush"><canvas data-device-chart aria-label="裝置歷史與預測圖"></canvas><div class="chart-empty" data-device-chart-empty ${numeric.length ? "hidden" : ""}>尚無歷史資料</div></div>
      <p class="chart-caption flush">實線為實測，虛線為 ${appState.horizon} 步預測；灰底為斷線，紅底為目前離線，藍底為延遲補傳的資料。</p></section>
    <section class="command-list"><div class="panel-heading flush"><div><p class="section-number">CONTROL + SCHEDULE</p><h2>控制與排程</h2></div></div>
      <p>${canCommand ? "命令先進入佇列，再由裝置領取並通過本機安全規則。" : "請以 Operator 或 Admin 登入，才能建立控制命令與排程。"}</p>
      <div class="detail-actions"><button class="primary-button" type="button" data-open-control ${canCommand ? "" : "disabled"}>建立控制命令</button><button class="secondary-button" type="button" data-open-login-from-device ${canCommand ? "hidden" : ""}>登入</button></div>
      ${canCommand ? `<form class="schedule-form" data-schedule-form><input name="device_id" type="hidden" value="${escapeHtml(device.id)}"/><label>排程名稱<input name="name" value="每日排程" required /></label><label>命令<select name="command">${device.capabilities.filter((item) => item !== "telemetry" && item !== "gateway").map((item) => `<option>${escapeHtml(item)}</option>`).join("") || "<option>set</option>"}</select></label><label>Cron（分 時 日 月 週）<input name="cron_expression" value="0 8 * * *" required /></label><label>參數 JSON<textarea name="parameters">{}</textarea></label><label>最大運轉秒數<input name="max_runtime_seconds" type="number" min="1" max="86400" value="60" /></label><label>安全說明<input name="safety_note" value="仍由裝置本機安全規則決定是否執行" /></label><button class="secondary-button" type="submit">儲存排程</button></form>` : ""}
      <div data-device-schedules></div><div data-device-commands></div></section>`;
  charts.device.canvas = root.querySelector("[data-device-chart]");
  charts.device.key = "";
  const metricSelect = root.querySelector("[data-device-metric]");
  const metric = numeric.some((item) => item.metric === preferredMetric) ? preferredMetric : numeric[0]?.metric;
  appState.currentDeviceMetric = metric || null;
  if (metric) {
    metricSelect.value = metric;
    metricSelect.addEventListener("change", () => { appState.currentDeviceMetric = metricSelect.value; drawDeviceChart(); });
    drawDeviceChart();
  }
  root.querySelector("[data-open-control]").addEventListener("click", () => openControlDialog(device));
  root.querySelector("[data-open-login-from-device]")?.addEventListener("click", () => openLogin());
  root.querySelector("[data-schedule-form]")?.addEventListener("submit", saveSchedule);
  if (appState.session.authenticated) await Promise.all([renderDeviceCommands(deviceId), renderDeviceSchedules(deviceId)]);
}

function drawDeviceChart() {
  const chart = charts.device;
  const metric = appState.currentDeviceMetric, deviceId = appState.currentDeviceId;
  if (!chart.canvas || !metric || !deviceId || !chart.canvas.isConnected) return;
  const hours = Math.max(24, appState.chartHours);
  loadHistory(chart, metric, [deviceId], hours).then((loaded) => { if (loaded) drawDeviceChart(); }).catch(() => {});
  const model = buildChartModel(chart, metric, [deviceId], hours, true);
  const empty = document.querySelector("[data-device-chart-empty]");
  const drawn = drawChart(chart.canvas, model);
  if (empty) empty.hidden = drawn;
}

async function renderDeviceCommands(deviceId) {
  const root = document.querySelector("[data-device-commands]");
  if (!root) return;
  try {
    const commands = await api(`/api/v1/manage/commands?device_id=${encodeURIComponent(deviceId)}&limit=20`);
    root.innerHTML = commands.length ? commands.map((command) => `<div class="command-row"><span>${escapeHtml(command.status)}</span><strong>${escapeHtml(command.command)} ${escapeHtml(JSON.stringify(command.parameters))}</strong><time>${formatTime(command.requested_at, { seconds: true })}</time></div>`).join("") : '<p class="metric-meta">尚無控制命令。</p>';
  } catch (error) { root.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`; }
}

async function renderDeviceSchedules(deviceId) {
  const root = document.querySelector("[data-device-schedules]"); if (!root) return;
  try {
    const schedules = await api(`/api/v1/manage/schedules?device_id=${encodeURIComponent(deviceId)}`);
    root.innerHTML = schedules.length ? `<h3>已設定排程</h3>${schedules.map((item) => `<div class="command-row"><span>${item.enabled ? "啟用" : "停用"}</span><strong>${escapeHtml(item.name)} · ${escapeHtml(item.cron_expression)}</strong><span>${escapeHtml(item.command)}</span></div>`).join("")}` : "";
  } catch (error) { root.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`; }
}

async function saveSchedule(event) {
  event.preventDefault(); const form = event.currentTarget;
  try {
    const body = {
      device_id: form.elements.device_id.value, name: form.elements.name.value, command: form.elements.command.value,
      cron_expression: form.elements.cron_expression.value, parameters: JSON.parse(form.elements.parameters.value || "{}"),
      max_runtime_seconds: Number(form.elements.max_runtime_seconds.value) || null, safety_note: form.elements.safety_note.value,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Taipei", enabled: true,
    };
    await api("/api/v1/manage/schedules", { method: "PUT", body }); showToast("排程已儲存"); await renderDeviceSchedules(body.device_id);
  } catch (error) { showToast(`排程儲存失敗：${error.message}`, "danger"); }
}

function openControlDialog(device) {
  if (!appState.session.authenticated) return openLogin();
  const form = document.querySelector("[data-control-form]");
  form.elements.device_id.value = device.id;
  const select = form.elements.command; select.replaceChildren();
  const capabilities = device.capabilities.filter((item) => item !== "telemetry" && item !== "gateway");
  (capabilities.length ? capabilities : ["set"]).forEach((command) => select.add(new Option(command, command)));
  selectors.controlDialog.showModal();
}

// ---------------------------------------------------------------- routing, session, admin

function showRoute(route) {
  appState.currentRoute = route;
  document.querySelectorAll("[data-view]").forEach((view) => {
    const active = view.dataset.view === route; view.hidden = !active; view.classList.toggle("is-active", active);
  });
  document.querySelectorAll(".nav-item[data-route]").forEach((button) => button.classList.toggle("is-active", button.dataset.route === route));
  window.scrollTo({ top: 0, behavior: "auto" });
  if (route === "overview") requestAnimationFrame(() => renderChartPanel());
  if (route === "admin") loadAdmin();
  if (route === "events") loadFullEvents();
}

async function loadFullEvents() {
  try { appState.fullEvents = await api("/api/v1/events?limit=500", { csrf: false }); renderEvents(); }
  catch (error) { showToast(`事件載入失敗：${error.message}`, "danger"); }
}

function openLogin(hint = "") {
  document.querySelector("[data-login-error]").hidden = true;
  document.querySelector("[data-login-hint]").textContent = hint || "瀏覽數據不需要登入；控制設備、排程與後台需要授權。";
  selectors.loginDialog.showModal();
}

function updateSessionUi() {
  const action = document.querySelector("[data-session-action]");
  const compactHeader = window.matchMedia("(max-width: 600px)").matches;
  action.textContent = appState.session.authenticated ? (compactHeader ? "登出" : `${appState.session.user.username} / 登出`) : "登入";
  const gate = document.querySelector("[data-admin-gate]");
  const shell = document.querySelector("[data-admin-shell]");
  const adminAuthorized = appState.session.authenticated && appState.session.user.role === "admin";
  gate.hidden = adminAuthorized; shell.hidden = !adminAuthorized;
  gate.querySelector("strong").textContent = appState.session.authenticated ? "需要 Admin 權限" : "後台需要登入";
  gate.querySelector("span").textContent = appState.session.authenticated ? "Operator 可在總覽卡片與設備頁控制；完整後台只提供 Admin。" : "Dashboard 保持公開；後台不會暴露 API Key 或控制功能。";
  gate.querySelector("button").hidden = appState.session.authenticated;
  document.querySelector("[data-admin-session]").textContent = appState.session.authenticated
    ? `${appState.session.user.username} / ${appState.session.user.role}`
    : "登入後可管理裝置、權限、資料保留、備份與通知整合。";
}

async function loadSession() {
  try { appState.session = await api("/api/v1/auth/me", { csrf: false }); }
  catch { appState.session = { authenticated: false, user: null, csrf_token: null }; }
  updateSessionUi();
}

async function loadAdmin() {
  updateSessionUi();
  if (!appState.session.authenticated || appState.session.user.role !== "admin") return;
  try {
    if (appState.adminTab === "system") await loadAdminSystem();
    if (appState.adminTab === "devices") await loadAdminDevices();
    if (appState.adminTab === "users") await loadAdminUsers();
    if (appState.adminTab === "audit") await loadAudit();
  } catch (error) { showToast(`後台載入失敗：${error.message}`, "danger"); }
}

async function loadAdminSystem() {
  const [settings, stats] = await Promise.all([api("/api/v1/manage/settings"), api("/api/v1/manage/database")]);
  const root = document.querySelector("[data-database-stats]");
  root.innerHTML = [
    ["目前空間", `${stats.physical_megabytes} MB`], ["原始數據", stats.counts.sensor_readings.toLocaleString("zh-TW")],
    ["事件", stats.counts.events.toLocaleString("zh-TW")], ["資料起點", formatTime(stats.first_recorded_at)], ["保存範圍", `${stats.retention_days} 天`],
  ].map(([term, value]) => `<div><dt>${term}</dt><dd>${escapeHtml(value)}</dd></div>`).join("");
  const form = document.querySelector("[data-settings-form]");
  for (const name of ["retention_days", "dashboard_refresh_seconds", "device_offline_seconds"]) form.elements[name].value = settings[name];
  form.elements.metric_limits.value = JSON.stringify(settings.metric_limits || {}, null, 2);
}

async function loadAdminDevices() {
  const [devices, keys] = await Promise.all([api("/api/v1/manage/devices"), api("/api/v1/manage/device-keys")]);
  const devicesRoot = document.querySelector("[data-admin-devices]");
  devicesRoot.innerHTML = devices.map((device) => `<details class="admin-list-row"><summary><strong>${escapeHtml(device.name)}</strong><span>${escapeHtml(device.id)} · ${escapeHtml(device.kind)}</span></summary>
    <form data-device-settings="${escapeHtml(device.id)}"><label>名稱<input name="name" value="${escapeHtml(device.name)}" required /></label><label>位置<input name="location" value="${escapeHtml(device.location)}" required /></label><label>裝置設定 JSON<textarea name="settings">${escapeHtml(JSON.stringify(device.settings, null, 2))}</textarea></label><label>圖表設定 JSON<textarea name="chart_config">${escapeHtml(JSON.stringify(device.chart_config, null, 2))}</textarea></label><button class="secondary-button" type="submit">儲存設備設定</button><button class="primary-button" type="button" data-create-key="${escapeHtml(device.id)}">建立 API Key</button></form></details>`).join("");
  devicesRoot.querySelectorAll("[data-device-settings]").forEach((form) => form.addEventListener("submit", (event) => saveDeviceSettings(event, devices.find((item) => item.id === form.dataset.deviceSettings))));
  devicesRoot.querySelectorAll("[data-create-key]").forEach((button) => button.addEventListener("click", () => createDeviceKey(button.dataset.createKey)));
  const keysRoot = document.querySelector("[data-device-keys]");
  keysRoot.innerHTML = keys.length ? keys.map((key) => `<div class="admin-list-row"><div><strong>${escapeHtml(key.label)}</strong><span>${escapeHtml(key.device_id)} · ${escapeHtml(key.key_id)}</span><small>${key.revoked_at ? "已撤銷" : `最後使用 ${formatTime(key.last_used_at)}`}</small></div>${key.revoked_at ? "" : `<button type="button" data-revoke-key="${escapeHtml(key.key_id)}">撤銷</button>`}</div>`).join("") : '<p>尚未建立 API Key。</p>';
  keysRoot.querySelectorAll("[data-revoke-key]").forEach((button) => button.addEventListener("click", async () => {
    if (!confirm("確定撤銷這組 API Key？裝置會立即無法上傳資料。")) return;
    await api(`/api/v1/manage/device-keys/${button.dataset.revokeKey}`, { method: "DELETE" }); showToast("API Key 已撤銷"); loadAdminDevices();
  }));
}

async function saveDeviceSettings(event, device) {
  event.preventDefault(); const form = event.currentTarget;
  try {
    const body = { ...device, name: form.elements.name.value, location: form.elements.location.value, settings: JSON.parse(form.elements.settings.value || "{}"), chart_config: JSON.parse(form.elements.chart_config.value || "{}") };
    await api(`/api/v1/manage/devices/${encodeURIComponent(device.id)}`, { method: "PUT", body });
    showToast("設備設定已儲存"); await refreshDashboard({ quiet: true });
  } catch (error) { showToast(`設備設定失敗：${error.message}`, "danger"); }
}

async function createDeviceKey(deviceId) {
  try {
    const result = await api(`/api/v1/manage/devices/${encodeURIComponent(deviceId)}/keys`, { method: "POST", body: { label: `generated-${new Date().toISOString().slice(0, 10)}` } });
    document.querySelector("[data-device-keys]").insertAdjacentHTML("afterbegin", `<div class="key-secret"><strong>請立即複製，離開後無法再次顯示：</strong><br>${escapeHtml(result.api_key)}</div>`);
    showToast("新的 API Key 已建立");
  } catch (error) { showToast(`API Key 建立失敗：${error.message}`, "danger"); }
}

async function loadAdminUsers() {
  const users = await api("/api/v1/manage/users");
  const root = document.querySelector("[data-user-list]");
  root.innerHTML = users.map((user) => `<div class="admin-list-row"><div><strong>${escapeHtml(user.username)}</strong><span>${escapeHtml(user.role)} · ${user.active ? "啟用" : "停用"}</span></div><select data-user-role="${user.id}" ${user.id === appState.session.user.id ? "disabled" : ""}><option value="viewer">viewer</option><option value="operator">operator</option><option value="admin">admin</option></select></div>`).join("");
  root.querySelectorAll("[data-user-role]").forEach((select) => {
    select.value = users.find((user) => user.id === Number(select.dataset.userRole)).role;
    select.addEventListener("change", async () => { await api(`/api/v1/manage/users/${select.dataset.userRole}`, { method: "PATCH", body: { role: select.value } }); showToast("角色已更新"); });
  });
}

async function loadAudit() {
  const rows = await api("/api/v1/manage/audit?limit=300");
  document.querySelector("[data-audit-list]").innerHTML = rows.map((row) => `<tr><td>${formatTime(row.created_at)}</td><td>${escapeHtml(`${row.actor_type}:${row.actor_id || "—"}`)}</td><td>${escapeHtml(row.action)}</td><td>${escapeHtml(`${row.target_type || ""}:${row.target_id || ""}`)}</td></tr>`).join("");
}

// ---------------------------------------------------------------- wiring

document.querySelectorAll("[data-route]").forEach((button) => {
  button.addEventListener("click", () => showRoute(button.dataset.route));
});

function applyTheme(dark) {
  document.body.dataset.theme = dark ? "dark" : "light";
  const toggle = document.querySelector("[data-theme-toggle]");
  toggle.setAttribute("aria-pressed", dark ? "true" : "false");
  document.querySelector('meta[name="theme-color"]').content = dark ? "#0b0f0e" : "#f4f1e7";
}

document.querySelector("[data-theme-toggle]").addEventListener("click", () => {
  const dark = !isDark();
  applyTheme(dark);
  try { localStorage.setItem("aquarium-theme", dark ? "dark" : "light"); } catch {}
  renderChartPanel();
  drawDeviceChart();
});

document.querySelector("[data-session-action]").addEventListener("click", async () => {
  if (!appState.session.authenticated) return openLogin();
  try {
    await api("/api/v1/auth/logout", { method: "POST", body: {} });
    appState.session = { authenticated: false, user: null, csrf_token: null };
    updateSessionUi(); showToast("已登出");
    if (appState.currentDeviceId && appState.currentRoute === "devices") renderDeviceDetail(appState.currentDeviceId, appState.currentDeviceMetric);
  } catch (error) { showToast(`登出失敗：${error.message}`, "danger"); }
});

document.querySelectorAll("[data-open-login]").forEach((button) => button.addEventListener("click", () => openLogin()));
document.querySelector("[data-close-dialog]").addEventListener("click", () => selectors.loginDialog.close());
document.querySelector("[data-close-control]").addEventListener("click", () => selectors.controlDialog.close());
[selectors.loginDialog, selectors.controlDialog].forEach((dialog) => dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); }));

document.querySelector("[data-login-form]").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget; const errorRoot = document.querySelector("[data-login-error]");
  try {
    const result = await api("/api/v1/auth/login", { method: "POST", csrf: false, body: { username: form.elements.username.value, password: form.elements.password.value } });
    appState.session = { authenticated: true, user: result.user, csrf_token: result.csrf_token };
    form.reset(); selectors.loginDialog.close(); updateSessionUi(); showToast(`歡迎，${result.user.username}`);
    if (appState.currentRoute === "admin") loadAdmin();
    if (appState.currentDeviceId && appState.currentRoute === "devices") renderDeviceDetail(appState.currentDeviceId, appState.currentDeviceMetric);
  } catch (error) { errorRoot.textContent = error.message === "invalid username or password" ? "帳號或密碼錯誤" : error.message; errorRoot.hidden = false; }
});

document.querySelector("[data-control-form]").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget;
  try {
    const deviceId = form.elements.device_id.value;
    await api(`/api/v1/manage/devices/${encodeURIComponent(deviceId)}/commands`, { method: "POST", body: { command: form.elements.command.value, parameters: JSON.parse(form.elements.parameters.value || "{}"), expires_in_seconds: Number(form.elements.expires_in_seconds.value) } });
    selectors.controlDialog.close(); showToast("控制命令已加入佇列"); await renderDeviceCommands(deviceId);
  } catch (error) { showToast(`命令建立失敗：${error.message}`, "danger"); }
});

document.querySelector("[data-restore-cards]").addEventListener("click", () => {
  selectors.metricGrid.querySelectorAll(".metric-card").forEach((card) => { card.hidden = false; }); saveCardLayout(); showToast("已顯示全部圖卡");
});

document.querySelector("[data-chart-metric]").addEventListener("change", (event) => {
  appState.chartMetric = event.target.value; appState.selectSignature = "";
  populateChartSelectors(); renderChartPanel();
});
document.querySelector("[data-chart-device]").addEventListener("change", (event) => {
  appState.chartDevice = event.target.value; appState.selectSignature = "";
  populateChartSelectors(); refreshServerModels().then(renderChartPanel);
});
document.querySelector("[data-horizon]").addEventListener("change", (event) => {
  appState.horizon = Number(event.target.value);
  for (const series of appState.series.values()) series.sync(appState.horizon);
  renderDashboard();
});
document.querySelector("[data-accuracy-step]").addEventListener("change", (event) => {
  appState.accuracyStep = event.target.value; renderChartPanel();
});
document.querySelectorAll("[data-hours]").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll("[data-hours]").forEach((item) => item.classList.toggle("is-active", item === button));
  appState.chartHours = Number(button.dataset.hours);
  document.querySelector("[data-export]").href = `/api/v1/export?hours=${appState.chartHours}`;
  renderChartPanel();
}));

document.querySelectorAll("[data-event-filter]").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll("[data-event-filter]").forEach((item) => item.classList.toggle("is-active", item === button));
  appState.eventFilter = button.dataset.eventFilter; renderEvents();
}));

document.querySelectorAll("[data-admin-tab]").forEach((button) => button.addEventListener("click", () => {
  appState.adminTab = button.dataset.adminTab;
  document.querySelectorAll("[data-admin-tab]").forEach((item) => item.classList.toggle("is-active", item === button));
  document.querySelectorAll("[data-admin-panel]").forEach((panel) => { const active = panel.dataset.adminPanel === appState.adminTab; panel.hidden = !active; panel.classList.toggle("is-active", active); });
  loadAdmin();
}));

document.querySelector("[data-settings-form]").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget;
  try {
    const body = {
      retention_days: Number(form.elements.retention_days.value),
      dashboard_refresh_seconds: Number(form.elements.dashboard_refresh_seconds.value),
      device_offline_seconds: Number(form.elements.device_offline_seconds.value),
      metric_limits: JSON.parse(form.elements.metric_limits.value || "{}"),
    };
    await api("/api/v1/manage/settings", { method: "PATCH", body }); showToast("系統設定已儲存"); await loadAdminSystem();
    await refreshDashboard({ quiet: true }); scheduleRefresh();
  } catch (error) { showToast(`設定儲存失敗：${error.message}`, "danger"); }
});

document.querySelector("[data-cleanup]").addEventListener("click", async () => {
  if (!confirm("確定依目前保存期限清理舊資料？建議先下載備份。")) return;
  try { const result = await api("/api/v1/manage/database/cleanup", { method: "POST", body: { vacuum: false } }); showToast(`清理完成：移除 ${result.deleted.sensor_readings} 筆原始數據`); await loadAdminSystem(); }
  catch (error) { showToast(`資料清理失敗：${error.message}`, "danger"); }
});

document.querySelector("[data-user-form]").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget;
  try { await api("/api/v1/manage/users", { method: "POST", body: { username: form.elements.username.value, password: form.elements.password.value, role: form.elements.role.value } }); form.reset(); showToast("帳號已建立"); await loadAdminUsers(); }
  catch (error) { showToast(`帳號建立失敗：${error.message}`, "danger"); }
});

document.querySelector("[data-alarm-form]").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget;
  try { await api("/api/v1/manage/alarms", { method: "POST", body: { alarm_type: "manual.test", severity: form.elements.severity.value, title: form.elements.title.value, message: form.elements.message.value, payload: { source: "admin-ui" } } }); showToast("測試警報已加入 outbox"); }
  catch (error) { showToast(`警報建立失敗：${error.message}`, "danger"); }
});

document.querySelector("[data-claim-alarms]").addEventListener("click", async () => {
  try { const alarms = await api("/api/v1/manage/alarms/claim?limit=20", { method: "POST", body: {} }); document.querySelector("[data-alarm-output]").textContent = JSON.stringify(alarms, null, 2); showToast(`已領取 ${alarms.length} 筆警報`); }
  catch (error) { showToast(`警報領取失敗：${error.message}`, "danger"); }
});

const chartResizeObserver = new ResizeObserver(() => { if (charts.main.model) drawChart(selectors.chart, charts.main.model); });
chartResizeObserver.observe(selectors.chart);

async function startApp() {
  let saved = null;
  try { saved = localStorage.getItem("aquarium-theme"); } catch {}
  applyTheme(saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches);
  await Promise.all([loadSession(), refreshDashboard()]);
  scheduleRefresh();
  setInterval(refreshServerModels, 30000);
}

startApp();
