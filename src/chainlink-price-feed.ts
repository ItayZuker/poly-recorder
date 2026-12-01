import { computeTwapAt } from "./asset-price-mode.js";
import { loadPolymarketCredentials, type PolymarketCredentials } from "./db/polymarket-credentials.js";
import { logService } from "./log-service.js";
import { roundPolymarketAssetPrice } from "./polymarket-display-price.js";

const POLYBOLT_URL = "wss://ws-live-v2.polymarket.com/ws";
/** Auth must complete before subscribe. Past this, reconnect. */
const AUTH_TIMEOUT_MS = 10_000;
/** Two channels per asset. Stay under PolyBolt's 64-subscription cap. */
const SUBSCRIBE_BATCH = 32;
/** Whole-socket silence (no raw Chainlink messages at all). */
const CONNECTION_STALL_TIMEOUT_MS = 45_000;
/** Per-asset silence — BTC can freeze while ETH/SOL still keep the socket alive. */
const ASSET_STALL_TIMEOUT_MS = 20_000;
const STALL_CHECK_INTERVAL_MS = 2_000;
const RECONNECT_DELAY_MS = 2_000;
/** If ws.close() never fires (sleep / hung socket), unblock reconnect. */
const CLOSE_WATCH_MS = 2_000;
const MAX_TICKS_PER_ASSET = 1_200;
const BOUNDARY_CAPTURE_MS = 2_500;
const BOUNDARY_TIMER_OFFSET_MS = 80;
const WINDOW_DURATIONS_SEC = [300, 900] as const;
const TRACKED_ASSETS = ["btc", "eth", "sol"] as const;

/** `btc/usd` (REST fallback) and `btcusd` (PolyBolt), limited to tracked assets. */
function assetFromPriceSymbol(symbol: string | undefined): string | null {
  if (!symbol) return null;
  const normalized = symbol.trim().toLowerCase();
  const slash = normalized.match(/^([a-z]+)\/usd$/);
  const compact = normalized.match(/^([a-z]+)usd$/);
  const asset = slash?.[1] ?? compact?.[1] ?? null;
  if (!asset || !TRACKED_ASSETS.includes(asset as (typeof TRACKED_ASSETS)[number])) return null;
  return asset;
}

interface PriceEntry {
  value: number;
  timestampMs: number;
  receivedAtMs: number;
}

interface PriceTick {
  value: number;
  timestampMs: number;
}

export class ChainlinkPriceFeed {
  private ws: WebSocket | null = null;
  private prices = new Map<string, PriceEntry>();
  private twapPrices = new Map<string, PriceEntry>();
  private tickHistory = new Map<string, PriceTick[]>();
  private windowOpens = new Map<string, number>();
  private windowCloses = new Map<string, number>();
  private boundaryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private boundaryCaptureDeltaMs = new Map<string, number>();
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private authed = false;
  private subscribedAssets = new Set<string>();
  /** Missing credentials or a rejected auth. Cleared only by process restart. */
  private credentialsHold = false;
  private missingCredsLogged = false;
  private drainingReconnects = 0;
  private subscribeRid = 0;
  private connectGeneration = 0;
  private activeCreds: PolymarketCredentials | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMessageAtMs = 0;
  /** Raw `price.crypto` only — TWAP must not keep the socket alive. */
  private lastRawChainlinkAtMs = 0;
  /** Per-asset raw PolyBolt receipt — REST fallback must not count as alive. */
  private lastRtdsAtMs = new Map<string, number>();
  private connectedAtMs = 0;
  private started = false;
  private connecting = false;
  private tearingDown = false;
  private closeWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<(asset: string, timestampMs: number) => void>();
  private twapListeners = new Set<(asset: string, windowSec: 30 | 60, timestampMs: number) => void>();
  private stallListeners = new Set<(asset: string) => void>();
  /** Assets currently in a stall episode (cleared when a fresh tick arrives). */
  private assetsInStall = new Set<string>();

  start(): void {
    if (this.started) return;
    this.started = true;
    this.connect();
    this.scheduleAllBoundaryCaptures();
  }

  stop(): void {
    this.started = false;
    this.clearBoundaryTimers();
    this.clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearCloseWatch();
    this.tearingDown = false;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  scheduleAllBoundaryCaptures(): void {
    for (const asset of TRACKED_ASSETS) {
      for (const durationSec of WINDOW_DURATIONS_SEC) {
        this.scheduleBoundaryCapture(asset, durationSec);
      }
    }
  }

  getLivePrice(asset: string, options?: { maxAgeMs?: number }): PriceEntry | undefined {
    const entry = this.prices.get(asset.toLowerCase());
    if (!entry) return undefined;
    if (
      options?.maxAgeMs != null &&
      Date.now() - entry.receivedAtMs > options.maxAgeMs
    ) {
      return undefined;
    }
    return entry;
  }

  getLiveTwap(
    asset: string,
    windowSec: 30 | 60,
    options?: { maxAgeMs?: number },
  ): PriceEntry | undefined {
    const entry = this.twapPrices.get(this.twapKey(asset, windowSec));
    if (!entry) return undefined;
    if (
      options?.maxAgeMs != null &&
      Date.now() - entry.receivedAtMs > options.maxAgeMs
    ) {
      return undefined;
    }
    return entry;
  }

  /** Homemade rolling average from raw Chainlink ticks — fallback when the official 60s feed is quiet. */
  getComputedTwap(
    asset: string,
    windowSec: 30 | 60,
    atMs = Date.now(),
  ): number | undefined {
    const ticks = this.tickHistory.get(asset.toLowerCase());
    if (!ticks?.length) return undefined;
    const samples = ticks.map((t) => ({ tMs: t.timestampMs, price: t.value }));
    const twap = computeTwapAt(samples, atMs, windowSec * 1000);
    return twap != null && Number.isFinite(twap)
      ? roundPolymarketAssetPrice(twap)
      : undefined;
  }

  resolveTwapPrice(asset: string, windowSec: 30 | 60, atMs = Date.now()): number | undefined {
    return this.getLiveTwap(asset, windowSec)?.value ?? this.getComputedTwap(asset, windowSec, atMs);
  }

  /** True when we have a recent tick for this asset (PolyBolt or REST fallback). */
  isAssetFresh(asset: string, maxAgeMs = ASSET_STALL_TIMEOUT_MS): boolean {
    return this.getLivePrice(asset, { maxAgeMs }) != null;
  }

  /** True when a raw `crypto_prices_chainlink` tick arrived recently (not REST). */
  isRawFresh(asset: string, maxAgeMs = ASSET_STALL_TIMEOUT_MS): boolean {
    const at = this.lastRtdsAtMs.get(asset.toLowerCase());
    return at != null && Date.now() - at <= maxAgeMs;
  }

  findClosestTick(
    asset: string,
    targetMs: number,
    maxDeltaMs = BOUNDARY_CAPTURE_MS,
  ): PriceTick | undefined {
    const ticks = this.tickHistory.get(asset.toLowerCase());
    if (!ticks?.length) {
      return undefined;
    }

    let best: PriceTick | undefined;
    let bestDelta = Infinity;
    let bestAfter: PriceTick | undefined;
    let bestAfterDelta = Infinity;

    for (const tick of ticks) {
      const delta = Math.abs(tick.timestampMs - targetMs);
      if (delta > maxDeltaMs) {
        continue;
      }
      if (tick.timestampMs >= targetMs && tick.timestampMs - targetMs < bestAfterDelta) {
        bestAfterDelta = tick.timestampMs - targetMs;
        bestAfter = tick;
      }
      if (delta < bestDelta) {
        bestDelta = delta;
        best = tick;
      }
    }

    return bestAfter ?? best;
  }

  getPriceAtWindowStart(asset: string, windowStartSec: number): number | undefined {
    const stored = this.getWindowOpen(asset, windowStartSec);
    const storedDelta = this.boundaryCaptureDeltaMs.get(this.windowKey(asset, windowStartSec));
    // Reject opens that were not captured near the boundary (e.g. old live fallback).
    if (stored != null && (storedDelta == null || storedDelta <= BOUNDARY_CAPTURE_MS)) {
      return stored;
    }

    const tick = this.findClosestTick(asset, windowStartSec * 1000);
    if (tick != null) {
      this.recordBoundaryCapture(asset, windowStartSec, tick.value, tick.timestampMs);
      return tick.value;
    }

    return undefined;
  }

  getWindowOpen(asset: string, windowStartSec: number): number | undefined {
    return this.windowOpens.get(this.windowKey(asset, windowStartSec));
  }

  getWindowClose(asset: string, windowStartSec: number): number | undefined {
    return this.windowCloses.get(this.windowKey(asset, windowStartSec));
  }

  setWindowOpen(asset: string, windowStartSec: number, price: number): void {
    this.windowOpens.set(this.windowKey(asset, windowStartSec), price);
  }

  setWindowClose(asset: string, windowStartSec: number, price: number): void {
    this.windowCloses.set(this.windowKey(asset, windowStartSec), price);
  }

  getPriceToBeat(
    asset: string,
    windowStartSec: number,
    prevWindowStartSec?: number,
  ): number | undefined {
    const atStart = this.getPriceAtWindowStart(asset, windowStartSec);
    if (atStart != null) {
      return atStart;
    }

    if (prevWindowStartSec != null) {
      const priorClose = this.getWindowClose(asset, prevWindowStartSec);
      if (priorClose != null) {
        this.setWindowOpen(asset, windowStartSec, priorClose);
        return priorClose;
      }
    }

    return undefined;
  }

  captureBoundary(
    asset: string,
    prevWindowStartSec: number,
    nextWindowStartSec: number,
    price: number,
    captureTimestampMs?: number,
  ): void {
    this.recordBoundaryCapture(
      asset,
      nextWindowStartSec,
      price,
      captureTimestampMs ?? nextWindowStartSec * 1000,
    );
    this.setWindowClose(asset, prevWindowStartSec, price);
  }

  tryCaptureEarlyWindowOpen(asset: string, windowStartSec: number): void {
    if (this.getWindowOpen(asset, windowStartSec) != null) {
      return;
    }

    const elapsedSec = Math.floor(Date.now() / 1000) - windowStartSec;
    if (elapsedSec < 0 || elapsedSec > 8) {
      return;
    }

    this.getPriceAtWindowStart(asset, windowStartSec);
  }

  private recordBoundaryCapture(
    asset: string,
    windowStartSec: number,
    price: number,
    captureTimestampMs: number,
  ): void {
    const key = this.windowKey(asset, windowStartSec);
    const targetMs = windowStartSec * 1000;
    const deltaMs = Math.abs(captureTimestampMs - targetMs);
    const existingDelta = this.boundaryCaptureDeltaMs.get(key);
    if (existingDelta != null && existingDelta <= deltaMs) {
      return;
    }

    this.boundaryCaptureDeltaMs.set(key, deltaMs);
    this.setWindowOpen(asset, windowStartSec, price);
  }

  private scheduleBoundaryCapture(asset: string, durationSec: number): void {
    const timerKey = `${asset}:${durationSec}`;
    const existing = this.boundaryTimers.get(timerKey);
    if (existing) {
      clearTimeout(existing);
    }

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const nextBoundarySec =
      (Math.floor(nowSec / durationSec) + 1) * durationSec;
    const delayMs = Math.max(
      0,
      nextBoundarySec * 1000 - nowMs + BOUNDARY_TIMER_OFFSET_MS,
    );

    const timer = setTimeout(() => {
      this.boundaryTimers.delete(timerKey);
      this.captureScheduledBoundary(asset, nextBoundarySec, durationSec);
      this.scheduleBoundaryCapture(asset, durationSec);
    }, delayMs);

    this.boundaryTimers.set(timerKey, timer);
  }

  private captureScheduledBoundary(
    asset: string,
    windowStartSec: number,
    durationSec: number,
  ): void {
    // Only accept a tick near the boundary. Never fall back to "live now" — if the
    // timer fires late that would lock a far-off price as PTB for the whole window.
    const tick = this.findClosestTick(asset, windowStartSec * 1000);
    if (!tick) {
      return;
    }

    this.captureBoundary(
      asset,
      windowStartSec - durationSec,
      windowStartSec,
      tick.value,
      tick.timestampMs,
    );
  }

  private tryCaptureFromTick(
    asset: string,
    timestampMs: number,
    value: number,
  ): void {
    for (const durationSec of WINDOW_DURATIONS_SEC) {
      const windowStartSec = Math.floor(timestampMs / 1000 / durationSec) * durationSec;
      const targetMs = windowStartSec * 1000;
      const deltaMs = Math.abs(timestampMs - targetMs);
      if (deltaMs > BOUNDARY_CAPTURE_MS) {
        continue;
      }

      const key = this.windowKey(asset, windowStartSec);
      const existingDelta = this.boundaryCaptureDeltaMs.get(key);
      if (existingDelta != null && existingDelta <= deltaMs) {
        continue;
      }

      this.captureBoundary(
        asset,
        windowStartSec - durationSec,
        windowStartSec,
        value,
        timestampMs,
      );
    }
  }

  private clearBoundaryTimers(): void {
    for (const timer of this.boundaryTimers.values()) {
      clearTimeout(timer);
    }
    this.boundaryTimers.clear();
  }

  private windowKey(asset: string, windowStartSec: number): string {
    return `${asset.toLowerCase()}:${windowStartSec}`;
  }

  private twapKey(asset: string, windowSec: 30 | 60): string {
    return `${asset.toLowerCase()}:${windowSec}`;
  }

  private storeTwapPoint(
    windowSec: 30 | 60,
    symbol: string | undefined,
    value: unknown,
    timestampMs: unknown,
    options?: { quiet?: boolean },
  ): void {
    const asset = assetFromPriceSymbol(symbol);
    if (!asset) return;

    const parsedRaw = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsedRaw)) return;
    const parsedValue = roundPolymarketAssetPrice(parsedRaw);
    const ts =
      typeof timestampMs === "number" && Number.isFinite(timestampMs)
        ? timestampMs
        : Date.now();

    const prev = this.twapPrices.get(this.twapKey(asset, windowSec));
    if (prev && ts < prev.timestampMs) return;

    this.twapPrices.set(this.twapKey(asset, windowSec), {
      value: parsedValue,
      timestampMs: ts,
      receivedAtMs: Date.now(),
    });
    if (!options?.quiet) this.notifyTwapUpdate(asset, windowSec, ts);
  }

  private clearAuthTimer(): void {
    if (!this.authTimer) return;
    clearTimeout(this.authTimer);
    this.authTimer = null;
  }

  private clearTimers(): void {
    this.clearAuthTimer();
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private clearCloseWatch(): void {
    if (!this.closeWatchTimer) return;
    clearTimeout(this.closeWatchTimer);
    this.closeWatchTimer = null;
  }

  private scheduleReconnect(delayMs = RECONNECT_DELAY_MS): void {
    if (!this.started || this.credentialsHold || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private connect(): void {
    if (!this.started || this.connecting || this.ws || this.credentialsHold) return;
    this.connecting = true;
    const generation = ++this.connectGeneration;
    void this.openSocket(generation);
  }

  private async openSocket(generation: number): Promise<void> {
    let creds: PolymarketCredentials | null = null;
    try {
      creds = await loadPolymarketCredentials();
    } catch (err) {
      this.connecting = false;
      if (!this.started) return;
      logService.warn("chainlink", `Polymarket credentials unreadable: ${String(err)}`);
      this.scheduleReconnect();
      return;
    }
    if (generation !== this.connectGeneration || !this.started || this.ws) {
      this.connecting = false;
      return;
    }
    if (!creds) {
      this.connecting = false;
      this.credentialsHold = true;
      if (!this.missingCredsLogged) {
        this.missingCredsLogged = true;
        logService.warn(
          "chainlink",
          "Polymarket credentials incomplete — Chainlink feed idle until restart",
        );
      }
      return;
    }

    this.activeCreds = creds;
    try {
      const ws = new WebSocket(POLYBOLT_URL);
      this.ws = ws;
      this.authed = false;
      this.subscribedAssets.clear();

      ws.addEventListener("open", () => {
        if (this.ws !== ws) return;
        this.connecting = false;
        const now = Date.now();
        this.lastMessageAtMs = now;
        this.connectedAtMs = now;
        this.lastRawChainlinkAtMs = 0;
        this.assetsInStall.clear();
        this.clearAuthTimer();
        ws.send(
          JSON.stringify({
            op: "auth",
            rid: "a1",
            auth: {
              apiKey: creds.apiKey,
              secret: creds.secret,
              passphrase: creds.passphrase,
            },
            chainlink_api_key: creds.chainlinkApiKey,
          }),
        );
        this.authTimer = setTimeout(() => {
          if (this.ws !== ws || this.authed) return;
          this.forceReconnect();
        }, AUTH_TIMEOUT_MS);
        this.stallTimer = setInterval(() => {
          this.checkStalls();
        }, STALL_CHECK_INTERVAL_MS);
      });

      ws.addEventListener("message", (event: MessageEvent) => {
        if (this.ws !== ws) return;
        const raw = typeof event.data === "string" ? event.data : String(event.data);
        if (!raw || raw === "PONG" || raw === "PING") return;
        this.lastMessageAtMs = Date.now();
        this.handleMessage(raw);
      });

      ws.addEventListener("close", (event: CloseEvent) => {
        if (this.ws !== ws) return;
        this.clearCloseWatch();
        this.tearingDown = false;
        this.ws = null;
        this.connecting = false;
        this.authed = false;
        this.subscribedAssets.clear();
        this.clearTimers();
        const code = event.code;
        const alreadyHeld = this.credentialsHold;
        if (alreadyHeld || code === 4001 || code === 4008) {
          this.credentialsHold = true;
          if (!alreadyHeld) {
            logService.warn(
              "chainlink",
              `PolyBolt closed ${code || "auth"} — Chainlink feed idle until restart`,
            );
          }
          return;
        }
        if (code === 4003) {
          if (this.drainingReconnects >= 1) {
            this.credentialsHold = true;
            logService.warn("chainlink", "PolyBolt draining — Chainlink feed idle until restart");
            return;
          }
          this.drainingReconnects += 1;
          this.scheduleReconnect(500 + Math.floor(Math.random() * 1_500));
          return;
        }
        this.scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        // close handler runs cleanup
      });
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }

  private sendSubscriptions(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.authed) return;
    const pending = TRACKED_ASSETS.filter((asset) => !this.subscribedAssets.has(asset));
    if (pending.length === 0) return;
    const subscriptions: Array<{ channel: string; filter: Record<string, string | number> }> = [];
    for (const asset of pending) {
      const symbol = `${asset}usd`;
      subscriptions.push({
        channel: "price.crypto",
        filter: { symbol, provider: "chainlink" },
      });
      subscriptions.push({
        channel: "price.crypto.twap",
        filter: { symbol, window_seconds: 60, provider: "chainlink" },
      });
      this.subscribedAssets.add(asset);
    }
    for (let i = 0; i < subscriptions.length; i += SUBSCRIBE_BATCH) {
      this.subscribeRid += 1;
      ws.send(
        JSON.stringify({
          op: "subscribe",
          rid: `s${this.subscribeRid}`,
          subscriptions: subscriptions.slice(i, i + SUBSCRIBE_BATCH),
        }),
      );
    }
  }

  private checkStalls(): void {
    if (this.credentialsHold || !this.authed) return;
    const now = Date.now();
    const stalledAssets: string[] = [];
    const connectedAt = this.connectedAtMs || now;
    const pastGrace = now - connectedAt >= ASSET_STALL_TIMEOUT_MS;

    const rawChainlinkStalled =
      pastGrace &&
      (this.lastRawChainlinkAtMs === 0 ||
        now - this.lastRawChainlinkAtMs > CONNECTION_STALL_TIMEOUT_MS);

    for (const asset of TRACKED_ASSETS) {
      const entry = this.prices.get(asset);
      const missing = !entry;
      const assetStale = entry
        ? now - entry.receivedAtMs > ASSET_STALL_TIMEOUT_MS
        : pastGrace;
      if (!missing && !assetStale) continue;
      if (!pastGrace && missing) continue;
      this.assetsInStall.add(asset);
      stalledAssets.push(asset);
    }

    if (stalledAssets.length === 0 && !rawChainlinkStalled) return;

    for (const asset of stalledAssets) {
      // Keep last print so Current / recording can use REST fallback.
      this.notifyStall(asset);
    }

    this.forceReconnect();
  }

  /**
   * Inject Polymarket crypto-price close while PolyBolt is silent.
   * Does not mark the raw socket alive — reconnect keeps trying.
   */
  ingestFallbackPrice(asset: string, value: number, timestampMs = Date.now()): void {
    const key = asset.trim().toLowerCase();
    if (!/^[a-z]+$/.test(key)) return;
    this.storePoint(`${key}/usd`, value, timestampMs, { restFallback: true });
  }

  /** Resume the PolyBolt socket after a drop or stall. Does not invent prices. */
  resumeSocket(): void {
    if (!this.started) {
      this.start();
      return;
    }
    this.forceReconnect();
  }

  /** Close and reschedule the PolyBolt socket (health watchdog / manual recovery). */
  forceReconnect(): void {
    if (this.tearingDown || this.credentialsHold) return;
    this.connectGeneration += 1;
    this.assetsInStall.clear();
    this.clearTimers();
    const ws = this.ws;
    if (!ws) {
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      this.ws = null;
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    this.tearingDown = true;
    this.ws = null;
    this.connecting = false;
    try {
      ws.close();
    } catch {
      this.tearingDown = false;
      this.scheduleReconnect();
      return;
    }
    this.clearCloseWatch();
    this.closeWatchTimer = setTimeout(() => {
      this.closeWatchTimer = null;
      if (!this.tearingDown) return;
      this.tearingDown = false;
      this.connecting = false;
      this.scheduleReconnect();
    }, CLOSE_WATCH_MS);
  }

  private holdCredentials(reason: string): void {
    this.credentialsHold = true;
    logService.warn("chainlink", `${reason} — Chainlink feed idle until restart`);
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.close();
      } catch {
        // close handler finishes cleanup
      }
    }
  }

  private priceNumber(payload: {
    value?: number | string;
    full_accuracy_value?: number | string;
  }): unknown {
    if (payload.full_accuracy_value != null && payload.full_accuracy_value !== "") {
      return payload.full_accuracy_value;
    }
    return payload.value;
  }

  private handleMessage(raw: string): void {
    let message: {
      op?: string;
      code?: string;
      channel?: string;
      snapshot?: boolean;
      dropped?: number;
      payload?: {
        symbol?: string;
        value?: number | string;
        full_accuracy_value?: number | string;
        timestamp?: number;
        window_seconds?: number;
        data?: Array<{
          timestamp?: number;
          value?: number | string;
          full_accuracy_value?: number | string;
        }>;
      };
    };

    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }

    if (message.op === "authed") {
      this.authed = true;
      this.drainingReconnects = 0;
      this.clearAuthTimer();
      this.sendSubscriptions();
      return;
    }
    if (message.op === "ping") {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ op: "pong" }));
      }
      return;
    }
    if (message.op === "error") {
      const code = message.code ?? "error";
      if (
        code === "auth_required" ||
        code === "chainlink_key_required" ||
        code === "bad_auth" ||
        code === "unauthorized"
      ) {
        this.holdCredentials(`PolyBolt ${code}`);
        return;
      }
      logService.warn("chainlink", `PolyBolt ${code}`);
      return;
    }
    if (message.op) return;
    if (message.dropped != null && message.dropped > 0) {
      logService.warn("chainlink", `PolyBolt dropped ${message.dropped} ${message.channel ?? "frames"}`);
    }

    const payload = message.payload;
    if (!payload) return;

    if (message.channel === "price.crypto.twap") {
      if (payload.window_seconds != null && payload.window_seconds !== 60) return;
      if (Array.isArray(payload.data)) {
        const points = [...payload.data].sort(
          (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
        );
        for (let i = 0; i < points.length; i += 1) {
          const point = points[i];
          this.storeTwapPoint(60, payload.symbol, this.priceNumber(point), point.timestamp, {
            quiet: i < points.length - 1,
          });
        }
        return;
      }
      this.storeTwapPoint(60, payload.symbol, this.priceNumber(payload), payload.timestamp);
      return;
    }

    if (message.channel !== "price.crypto") return;

    if (Array.isArray(payload.data)) {
      const points = [...payload.data].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
      for (let i = 0; i < points.length; i += 1) {
        const point = points[i];
        this.storePoint(payload.symbol, this.priceNumber(point), point.timestamp, {
          quiet: i < points.length - 1,
        });
      }
      return;
    }

    this.storePoint(payload.symbol, this.priceNumber(payload), payload.timestamp);
  }

  private storePoint(
    symbol: string | undefined,
    value: unknown,
    timestampMs: unknown,
    options?: { restFallback?: boolean; quiet?: boolean },
  ): void {
    const asset = assetFromPriceSymbol(symbol);
    if (!asset) return;

    const parsedRaw = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsedRaw)) return;
    const parsedValue = roundPolymarketAssetPrice(parsedRaw);

    const ts =
      typeof timestampMs === "number" && Number.isFinite(timestampMs)
        ? timestampMs
        : Date.now();

    // Drop out-of-order / replayed oracle stamps so trading never rewinds phase.
    const prev = this.prices.get(asset);
    if (prev && ts < prev.timestampMs) return;

    this.prices.set(asset, {
      value: parsedValue,
      timestampMs: ts,
      receivedAtMs: Date.now(),
    });
    if (!options?.restFallback) {
      this.lastRawChainlinkAtMs = Date.now();
      this.lastRtdsAtMs.set(asset, Date.now());
      this.assetsInStall.delete(asset);
    }

    const ticks = this.tickHistory.get(asset) ?? [];
    ticks.push({ value: parsedValue, timestampMs: ts });
    if (ticks.length > MAX_TICKS_PER_ASSET) {
      ticks.splice(0, ticks.length - MAX_TICKS_PER_ASSET);
    }
    this.tickHistory.set(asset, ticks);

    this.tryCaptureFromTick(asset, ts, parsedValue);
    if (!options?.restFallback && !options?.quiet) {
      this.notifyUpdate(asset, ts);
    }
  }

  onUpdate(listener: (asset: string, timestampMs: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onTwapUpdate(
    listener: (asset: string, windowSec: 30 | 60, timestampMs: number) => void,
  ): () => void {
    this.twapListeners.add(listener);
    return () => this.twapListeners.delete(listener);
  }

  onAssetStall(listener: (asset: string) => void): () => void {
    this.stallListeners.add(listener);
    return () => this.stallListeners.delete(listener);
  }

  private notifyUpdate(asset: string, timestampMs: number): void {
    for (const listener of this.listeners) {
      listener(asset, timestampMs);
    }
  }

  private notifyTwapUpdate(asset: string, windowSec: 30 | 60, timestampMs: number): void {
    for (const listener of this.twapListeners) {
      listener(asset, windowSec, timestampMs);
    }
  }

  private notifyStall(asset: string): void {
    for (const listener of this.stallListeners) {
      listener(asset);
    }
  }
}

export const chainlinkPriceFeed = new ChainlinkPriceFeed();
export { ASSET_STALL_TIMEOUT_MS };
