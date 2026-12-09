// @effect-diagnostics nodeBuiltinImport:off -- The relay tunnel pipes raw sockets to the local server.
import * as NodeNet from "node:net";

import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type {
  CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntimeStatus,
  ConnectorFacts,
} from "./ManagedEndpointRuntime.ts";

/** Must match the relay's `RELAY_TUNNEL_SUBPROTOCOL`. */
const SUBPROTOCOL = "nekocode-tunnel.v1";
const MAX_RECONNECT_DELAY_MS = 30_000;

type ControlMessage =
  | {
      readonly type: "hello";
      readonly hostname: string;
      readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
    }
  | { readonly type: "open"; readonly id: string };

const isLoopback = (host: string) => {
  const bare = host.replace(/^\[(.*)\]$/u, "$1").toLowerCase();
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost";
};

const isRelayWebSocket = (
  config: RelayManagedEndpointRuntimeConfig | null,
): config is RelayManagedEndpointRuntimeConfig & { readonly connectUrl: string } =>
  config?.transport === "relay_websocket" && typeof config.connectUrl === "string";

const configKey = (config: RelayManagedEndpointRuntimeConfig & { readonly connectUrl: string }) =>
  `${config.connectUrl}\n${config.connectorToken}`;

const toBuffer = (data: unknown): Buffer =>
  typeof data === "string"
    ? Buffer.from(data)
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.alloc(0);

/** Holds the control connection to the relay and opens one data WebSocket per public connection. */
class RelayTunnelConnection {
  hello: Extract<ControlMessage, { type: "hello" }> | null = null;
  private control: WebSocket | null = null;
  private stopped = false;
  private reconnectDelay = 1_000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly streams = new Set<{ close: () => void }>();

  private readonly connectUrl: string;
  private readonly token: string;
  private readonly onChange: (connected: boolean) => void;

  constructor(connectUrl: string, token: string, onChange: (connected: boolean) => void) {
    this.connectUrl = connectUrl;
    this.token = token;
    this.onChange = onChange;
  }

  start() {
    if (this.stopped) return;
    const control = new WebSocket(`${this.connectUrl}/connect`, [SUBPROTOCOL, this.token]);
    this.control = control;
    control.addEventListener("message", (event) => {
      let message: ControlMessage;
      try {
        message = JSON.parse(toBuffer(event.data).toString("utf8")) as ControlMessage;
      } catch {
        return;
      }
      if (message.type === "hello") {
        if (!isLoopback(message.origin.localHttpHost)) {
          control.close(4002, "origin must be loopback");
          return;
        }
        this.hello = message;
        this.reconnectDelay = 1_000;
        this.onChange(true);
      } else if (message.type === "open" && this.hello) {
        this.openStream(message.id, this.hello.origin);
      }
    });
    control.addEventListener("close", () => {
      if (this.control !== control) return;
      this.control = null;
      const wasConnected = this.hello !== null;
      this.hello = null;
      if (wasConnected) this.onChange(false);
      this.scheduleReconnect();
    });
    control.addEventListener("error", () => {
      // A close event follows; reconnecting happens there.
    });
  }

  reconnectNow() {
    this.control?.close();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.control?.close();
    this.control = null;
    for (const stream of this.streams) stream.close();
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    this.reconnectTimer = setTimeout(() => this.start(), delay);
  }

  private openStream(
    id: string,
    origin: { readonly localHttpHost: string; readonly localHttpPort: number },
  ) {
    const data = new WebSocket(`${this.connectUrl}/data/${id}`, [SUBPROTOCOL, this.token]);
    data.binaryType = "arraybuffer";
    const socket = NodeNet.connect({
      host: origin.localHttpHost.replace(/^\[(.*)\]$/u, "$1"),
      port: origin.localHttpPort,
    });
    const queued: Array<Buffer> = [];
    let socketReady = false;
    const entry = {
      close: () => {
        socket.destroy();
        if (data.readyState === WebSocket.OPEN || data.readyState === WebSocket.CONNECTING) {
          data.close();
        }
        this.streams.delete(entry);
      },
    };
    this.streams.add(entry);
    socket.on("connect", () => {
      socketReady = true;
      for (const chunk of queued.splice(0)) socket.write(chunk);
    });
    data.addEventListener("message", (event) => {
      const chunk = toBuffer(event.data);
      if (socketReady) socket.write(chunk);
      else queued.push(chunk);
    });
    socket.on("data", (chunk) => {
      if (data.readyState === WebSocket.OPEN) data.send(chunk);
    });
    socket.on("close", entry.close);
    socket.on("error", entry.close);
    data.addEventListener("close", entry.close);
    data.addEventListener("error", entry.close);
  }
}

/**
 * Runs the relay's WebSocket tunnel for configs that ask for it and leaves every other config
 * to the cloudflared runtime it wraps.
 */
export const withRelayTunnel = Effect.fn("RelayTunnelConnector.withRelayTunnel")(function* (
  inner: CloudManagedEndpointRuntime["Service"],
) {
  const readiness = yield* Queue.unbounded<void>();
  const connected = yield* Queue.unbounded<void>();
  let active: { readonly key: string; readonly connector: RelayTunnelConnection } | null = null;

  const stopActive = Effect.sync(() => {
    active?.connector.stop();
    active = null;
  });
  yield* Effect.addFinalizer(() => stopActive);

  const runningStatus = (
    config: RelayManagedEndpointRuntimeConfig,
  ): CloudManagedEndpointRuntimeStatus => ({
    status: "running",
    providerKind: "cloudflare_tunnel",
    pid: process.pid,
    ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
    ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
  });

  const connectAllowed = ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy);
  const applyConfig = (config: RelayManagedEndpointRuntimeConfig | null) =>
    Effect.succeed(connectAllowed ? config : null).pipe(
      Effect.flatMap((config) =>
        Effect.gen(function* () {
          if (!isRelayWebSocket(config)) {
            yield* stopActive;
            return yield* inner.applyConfig(config);
          }
          yield* inner.applyConfig(null);
          const key = configKey(config);
          if (active?.key !== key) {
            yield* stopActive;
            const connector = new RelayTunnelConnection(
              config.connectUrl,
              config.connectorToken,
              (up) => {
                Queue.offerUnsafe(readiness, undefined);
                if (up) Queue.offerUnsafe(connected, undefined);
              },
            );
            active = { key, connector };
            connector.start();
          }
          return runningStatus(config);
        }),
      ),
    );

  const inspectConnector = Effect.suspend(() => {
    if (!active) return inner.inspectConnector;
    const hello = active.connector.hello;
    return Effect.succeed<ConnectorFacts>({
      pid: process.pid,
      readyConnections: hello ? 1 : 0,
      hostname: hello?.hostname ?? null,
      origin: hello ? `http://${hello.origin.localHttpHost}:${hello.origin.localHttpPort}` : null,
      protocol: "websocket",
    });
  });

  const restartConnector = (pid: number, stillDead: Effect.Effect<boolean>) =>
    Effect.suspend(() => {
      if (!active) return inner.restartConnector(pid, stillDead);
      const current = active;
      return stillDead.pipe(
        Effect.map((dead) => {
          if (pid !== process.pid || !dead) return false;
          current.connector.reconnectNow();
          return true;
        }),
      );
    });

  return {
    ...inner,
    applyConfig,
    inspectConnector,
    readinessChanged: Stream.merge(inner.readinessChanged, Stream.fromQueue(readiness)),
    tunnelConnected: Stream.merge(inner.tunnelConnected, Stream.fromQueue(connected)),
    restartConnector,
  } satisfies CloudManagedEndpointRuntime["Service"];
});
