import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl, wsUrl } from '../utils/api';
import {
  createEmptyRoomState,
  type ClientMessage,
  type DeviceSlot,
  type RoomPlaybackState,
  type ServerMessage,
  type VideoSource,
  type WebRTCSignalPayload,
} from '../shared/protocol';
import {
  computeClockSample,
  MAX_CLOCK_SAMPLES,
  selectBestClockOffset,
  shouldApplyIncomingSeq,
  type ClockSample,
} from '../utils/syncEngine';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

interface UseRoomSocketOptions {
  enabled: boolean;
  onSignal?: (from: DeviceSlot, payload: WebRTCSignalPayload) => void;
  onStateEvent?: (state: RoomPlaybackState, serverTimeMs: number) => void;
}

export function useRoomSocket({ enabled, onSignal, onStateEvent }: UseRoomSocketOptions) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [slot, setSlot] = useState<DeviceSlot | null>(null);
  const [connectedSlots, setConnectedSlots] = useState<DeviceSlot[]>([]);
  const [roomLocked, setRoomLocked] = useState(false);
  const [roomState, setRoomState] = useState<RoomPlaybackState>(() => createEmptyRoomState());
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const slotRef = useRef<DeviceSlot | null>(null);
  const clockSamplesRef = useRef<ClockSample[]>([]);
  const clockOffsetRef = useRef<number>(0);
  const localSeqRef = useRef<number>(0);
  const onSignalRef = useRef(onSignal);
  const onStateEventRef = useRef(onStateEvent);

  slotRef.current = slot;
  onSignalRef.current = onSignal;
  onStateEventRef.current = onStateEvent;

  const getEstimatedServerNowMs = useCallback(() => Date.now() + clockOffsetRef.current, []);

  const applyAuthoritativeState = useCallback((nextState: RoomPlaybackState, serverTimeMs: number) => {
    if (!shouldApplyIncomingSeq(localSeqRef.current, nextState.seq)) {
      return;
    }
    localSeqRef.current = nextState.seq;
    clockOffsetRef.current = serverTimeMs - Date.now();
    setRoomState(nextState);
    onStateEventRef.current?.(nextState, serverTimeMs);
  }, []);

  const sendViaHttp = useCallback(
    async (msg: ClientMessage) => {
      try {
        const res = await fetch(apiUrl('/api/command'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slot: slotRef.current || 'http',
            command: msg,
          }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as { state?: RoomPlaybackState; serverTimeMs?: number };
        if (data.state && typeof data.serverTimeMs === 'number') {
          setStatus('connected');
          setLastError(null);
          applyAuthoritativeState(data.state, data.serverTimeMs);
        }
      } catch {
        setLastError('Sync connection unavailable.');
      }
    },
    [applyAuthoritativeState]
  );

  const send = useCallback(
    (msg: ClientMessage) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
        return;
      }
      // Never silently drop playback or source commands if WebSocket is closed/blocked
      if (msg.type === 'play' || msg.type === 'pause' || msg.type === 'seek' || msg.type === 'set_source' || msg.type === 'rate') {
        void sendViaHttp(msg);
      }
    },
    [sendViaHttp]
  );

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let pollTimer: number | null = null;
    let attempt = 0;

    const pollHttpState = async () => {
      if (cancelled) return;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
      try {
        const started = Date.now();
        const res = await fetch(apiUrl('/api/state'), { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          state?: RoomPlaybackState;
          serverTimeMs?: number;
          connectedSlots?: DeviceSlot[];
        };
        if (data.connectedSlots) setConnectedSlots(data.connectedSlots);
        setRttMs(Math.max(1, Date.now() - started));
        setStatus('connected');
        if (data.state && typeof data.serverTimeMs === 'number') {
          applyAuthoritativeState(data.state, data.serverTimeMs);
        }
      } catch {
        if (!cancelled && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) {
          setStatus(navigator.onLine ? 'reconnecting' : 'offline');
        }
      }
    };

    const connect = () => {
      if (cancelled) return;
      setStatus((prev) => (prev === 'connected' ? prev : attempt === 0 ? 'connecting' : 'reconnecting'));

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl('/ws'));
      } catch {
        void pollHttpState();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        attempt = 0;
        setStatus('connected');
        setLastError(null);
        ws.send(JSON.stringify({ type: 'ping', clientSentAt: Date.now() } satisfies ClientMessage));
        window.setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', clientSentAt: Date.now() } satisfies ClientMessage));
          }
        }, 250);
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', clientSentAt: Date.now() } satisfies ClientMessage));
          }
        }, 12_000);
      };

      ws.onmessage = (evt) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(evt.data)) as ServerMessage;
        } catch {
          return;
        }

        const now = Date.now();
        switch (msg.type) {
          case 'welcome': {
            setSlot(msg.slot);
            setConnectedSlots(msg.connectedSlots);
            setRoomLocked(msg.roomLocked);
            clockSamplesRef.current = [{ rttMs: 0, offsetMs: msg.serverTimeMs - now }];
            clockOffsetRef.current = msg.serverTimeMs - now;
            localSeqRef.current = msg.state.seq;
            setRoomState(msg.state);
            onStateEventRef.current?.(msg.state, msg.serverTimeMs);
            break;
          }
          case 'pong': {
            const sample = computeClockSample(msg.clientSentAt, msg.serverTimeMs, now);
            const samples = clockSamplesRef.current;
            samples.push(sample);
            if (samples.length > MAX_CLOCK_SAMPLES) samples.shift();
            clockOffsetRef.current = selectBestClockOffset(samples);
            setRttMs(Math.round(sample.rttMs));
            break;
          }
          case 'presence': {
            setConnectedSlots(msg.connectedSlots);
            setRoomLocked(msg.roomLocked);
            break;
          }
          case 'state': {
            applyAuthoritativeState(msg.state, msg.serverTimeMs);
            break;
          }
          case 'signal': {
            onSignalRef.current?.(msg.from, msg.payload);
            break;
          }
          case 'error': {
            setLastError(msg.message);
            break;
          }
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        wsRef.current = null;
        if (cancelled) return;
        // Immediately sync over HTTP so UI stays working seamlessly even when WS drops/is blocked
        void pollHttpState();
        const delay = Math.min(10_000, 500 * Math.pow(1.6, attempt));
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        void pollHttpState();
      };
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'ping', clientSentAt: Date.now() } satisfies ClientMessage));
          wsRef.current.send(JSON.stringify({ type: 'sync_request' } satisfies ClientMessage));
        } else if (!cancelled) {
          void pollHttpState();
          if (!wsRef.current) connect();
        }
      }
    };

    const handleOnline = () => {
      if (!cancelled) {
        attempt = 0;
        void pollHttpState();
        if (!wsRef.current) connect();
      }
    };

    const handleOffline = () => {
      setStatus('offline');
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Fetch initial room state immediately over HTTP AND open WebSocket in parallel
    void pollHttpState();
    connect();
    pollTimer = window.setInterval(() => {
      void pollHttpState();
    }, 2000);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [enabled, applyAuthoritativeState]);

  const sendPlay = useCallback(
    (positionSec: number) => {
      setRoomState((prev) => ({
        ...prev,
        isPlaying: true,
        positionSec: Math.max(0, positionSec),
        anchorServerTimeMs: Date.now() + clockOffsetRef.current,
      }));
      send({ type: 'play', positionSec, baseSeq: localSeqRef.current });
    },
    [send]
  );

  const sendPause = useCallback(
    (positionSec: number) => {
      setRoomState((prev) => ({
        ...prev,
        isPlaying: false,
        positionSec: Math.max(0, positionSec),
        anchorServerTimeMs: Date.now() + clockOffsetRef.current,
      }));
      send({ type: 'pause', positionSec, baseSeq: localSeqRef.current });
    },
    [send]
  );

  const sendSeek = useCallback(
    (positionSec: number, isPlaying?: boolean) => {
      setRoomState((prev) => ({
        ...prev,
        isPlaying: typeof isPlaying === 'boolean' ? isPlaying : prev.isPlaying,
        positionSec: Math.max(0, positionSec),
        anchorServerTimeMs: Date.now() + clockOffsetRef.current,
      }));
      send({ type: 'seek', positionSec, isPlaying, baseSeq: localSeqRef.current });
    },
    [send]
  );

  const sendSetSource = useCallback(
    (source: VideoSource | null, startPositionSec = 0, autoPlay = false) => {
      // Optimistically show the selected video immediately even before the server round-trip finishes
      setRoomState((prev) => ({
        ...prev,
        source,
        isPlaying: Boolean(autoPlay && source),
        positionSec: Math.max(0, startPositionSec),
        anchorServerTimeMs: Date.now() + clockOffsetRef.current,
        playbackRate: 1,
      }));
      send({ type: 'set_source', source, startPositionSec, autoPlay });
    },
    [send]
  );

  const sendSignal = useCallback(
    (payload: WebRTCSignalPayload) => send({ type: 'signal', payload }),
    [send]
  );

  const requestSync = useCallback(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'sync_request' } satisfies ClientMessage));
    } else {
      void fetch(apiUrl('/api/state'), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { state?: RoomPlaybackState; serverTimeMs?: number } | null) => {
          if (data?.state && typeof data.serverTimeMs === 'number') {
            applyAuthoritativeState(data.state, data.serverTimeMs);
          }
        })
        .catch(() => {});
    }
  }, [applyAuthoritativeState]);

  const onlineCount = connectedSlots.length;
  const partnerOnline = Boolean(slot ? connectedSlots.some((s) => s !== slot) : connectedSlots.length > 1);

  return {
    status,
    slot,
    partnerOnline,
    onlineCount,
    connectedSlots,
    roomLocked,
    roomState,
    rttMs,
    lastError,
    getEstimatedServerNowMs,
    sendPlay,
    sendPause,
    sendSeek,
    sendSetSource,
    sendSignal,
    requestSync,
  };
}
