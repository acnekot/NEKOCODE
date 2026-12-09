// @effect-diagnostics nodeBuiltinImport:off -- The fallback tunnel proxies raw sockets with Node's net and http servers.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { WebSocketServer, type WebSocket } from "ws";

import {
  ManagedEndpointDnsClient,
  ManagedEndpointTunnelClientError,
  type ManagedEndpointTunnel,
  ManagedEndpointTunnelClient,
} from "./ManagedEndpointProvider.ts";

/**
 * The relay's own tunnel for relays without Cloudflare. It mirrors the Cloudflare tunnel API and
 * pipes each public connection's raw bytes over a WebSocket the host opens on request. Caddy must
 * not reuse upstream connections: a whole connection is routed by its first request's Host.
 */
export const RELAY_TUNNEL_SUBPROTOCOL = "nekocode-tunnel.v1";
const TUNNEL_ID_PREFIX = "rt-";
const MAX_HEAD_BYTES = 64 * 1024;
const OPEN_STREAM_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 25_000;

export type RelayTunnelControlMessage =
  | {
      readonly type: "hello";
      readonly hostname: string;
      readonly origin: RelayManagedEndpointOrigin;
    }
  | { readonly type: "open"; readonly id: string };

/** The parts of a managed-endpoint allocation the tunnel routes by. */
export interface TunnelAllocation {
  readonly hostname: string;
  readonly tunnelId: string | null;
  readonly tunnelReleasedAt: string | null;
  readonly origin: RelayManagedEndpointOrigin | null;
}

export interface RelayTunnelOptions {
  readonly secret: Uint8Array;
  readonly controlPort: number;
  readonly publicPort: number;
  readonly host: string;
  readonly lookupTunnel: (tunnelName: string) => Effect.Effect<TunnelAllocation | null, unknown>;
  readonly hostnameExists: (hostname: string) => Effect.Effect<boolean, unknown>;
}

export const relayTunnelIdForName = (name: string) =>
  `${TUNNEL_ID_PREFIX}${Buffer.from(name, "utf8").toString("base64url")}`;

export const relayTunnelNameForId = (tunnelId: string): string | null => {
  if (!tunnelId.startsWith(TUNNEL_ID_PREFIX)) return null;
  const name = Buffer.from(tunnelId.slice(TUNNEL_ID_PREFIX.length), "base64url").toString("utf8");
  return name.length > 0 && relayTunnelIdForName(name) === tunnelId ? name : null;
};

const sign = (secret: Uint8Array, tunnelId: string) =>
  NodeCrypto.createHmac("sha256", secret).update(tunnelId).digest("base64url");

export const relayTunnelToken = (secret: Uint8Array, tunnelId: string) =>
  `${tunnelId}.${sign(secret, tunnelId)}`;

export const verifyRelayTunnelToken = (secret: Uint8Array, token: string): string | null => {
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return null;
  const tunnelId = token.slice(0, separator);
  const expected = Buffer.from(sign(secret, tunnelId));
  const actual = Buffer.from(token.slice(separator + 1));
  return expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual)
    ? tunnelId
    : null;
};

/** The token a connector offers as its second WebSocket subprotocol. */
const tokenFromProtocols = (header: string | undefined): string | null => {
  const offered = (header ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return offered[0] === RELAY_TUNNEL_SUBPROTOCOL && offered[1] ? offered[1] : null;
};

const normalizeHost = (value: string) =>
  value.trim().toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");

/** Reads the Host header of the first request in a raw HTTP/1.x stream. */
export const readRequestHost = (head: Buffer): string | null => {
  const text = head.toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  if (end === -1) return null;
  for (const line of text.slice(0, end).split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "host") {
      return normalizeHost(line.slice(colon + 1));
    }
  }
  return null;
};

const formatOriginService = (origin: RelayManagedEndpointOrigin) => {
  const host = origin.localHttpHost.includes(":")
    ? `[${origin.localHttpHost.replace(/^\[(.*)\]$/u, "$1")}]`
    : origin.localHttpHost;
  return `http://${host}:${origin.localHttpPort}`;
};

const tunnelError = (
  operation: ConstructorParameters<typeof ManagedEndpointTunnelClientError>[0]["operation"],
  tunnelId: string | undefined,
  cause: unknown,
) =>
  new ManagedEndpointTunnelClientError({
    operation,
    ...(tunnelId === undefined ? {} : { tunnelId }),
    cause,
  });

const notFound = { _tag: "NotFound", status: 404 } as const;

interface Connector {
  readonly tunnelId: string;
  readonly hostname: string;
  readonly socket: WebSocket;
}

interface PendingStream {
  readonly tunnelId: string;
  readonly client: NodeNet.Socket;
  readonly head: Buffer;
  readonly timer: ReturnType<typeof setTimeout>;
}

const writeStatus = (socket: NodeNet.Socket, status: string, body: string) => {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
};

const pipeSocketToWebSocket = (client: NodeNet.Socket, socket: WebSocket, head: Buffer) => {
  if (head.length > 0) socket.send(head);
  client.on("data", (chunk) => {
    socket.send(chunk);
    // Backpressure: pause the client while the WebSocket buffer drains.
    if (socket.bufferedAmount > 4 * 1024 * 1024) {
      client.pause();
      const resume = () => {
        if (socket.bufferedAmount < 1024 * 1024) client.resume();
        else setTimeout(resume, 10);
      };
      setTimeout(resume, 10);
    }
  });
  socket.on("message", (data: Buffer | ArrayBuffer | Array<Buffer>) => {
    const chunk = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    if (!client.write(chunk)) {
      socket.pause();
      client.once("drain", () => socket.resume());
    }
  });
  const closeBoth = () => {
    if (!client.destroyed) client.end();
    if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
      socket.close();
    }
  };
  client.on("close", closeBoth);
  client.on("error", closeBoth);
  socket.on("close", closeBoth);
  socket.on("error", closeBoth);
};

/** Starts the tunnel servers and returns the tunnel and DNS clients the provider uses. */
export const make = Effect.fn("RelayTunnel.make")(function* (options: RelayTunnelOptions) {
  const context = yield* Effect.context<never>();
  const run = <A>(effect: Effect.Effect<A, unknown>) =>
    Effect.runPromiseWith(context)(effect.pipe(Effect.orElseSucceed(() => null as A)));
  const connectors = new Map<string, Connector>();
  const pending = new Map<string, PendingStream>();
  const createdAt = new Map<string, string>();
  const inactiveSince = new Map<string, string>();
  const nowIso = () => new Date().toISOString();

  const disconnect = (tunnelId: string) => {
    for (const [hostname, connector] of connectors) {
      if (connector.tunnelId === tunnelId) {
        connectors.delete(hostname);
        connector.socket.close(4001, "tunnel disconnected");
      }
    }
  };

  /** A token only opens a tunnel that still has a live allocation with that id. */
  const resolveConnector = async (token: string | null) => {
    if (!token) return null;
    const tunnelId = verifyRelayTunnelToken(options.secret, token);
    const tunnelName = tunnelId ? relayTunnelNameForId(tunnelId) : null;
    if (!tunnelId || !tunnelName) return null;
    const allocation = await run(options.lookupTunnel(tunnelName));
    if (
      !allocation ||
      allocation.tunnelId !== tunnelId ||
      allocation.tunnelReleasedAt !== null ||
      allocation.origin === null
    ) {
      return null;
    }
    return { tunnelId, hostname: normalizeHost(allocation.hostname), origin: allocation.origin };
  };

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has(RELAY_TUNNEL_SUBPROTOCOL) ? RELAY_TUNNEL_SUBPROTOCOL : false,
  });

  const control = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://relay.internal");
    // Caddy asks before it issues an on-demand certificate for a tunnel hostname.
    if (url.pathname === "/v1/tunnel/ask") {
      const domain = normalizeHost(url.searchParams.get("domain") ?? "");
      void run(options.hostnameExists(domain)).then((known) => {
        response.writeHead(known ? 200 : 404).end();
      });
      return;
    }
    response.writeHead(404).end();
  });

  control.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://relay.internal");
    const token = tokenFromProtocols(request.headers["sec-websocket-protocol"]);
    void resolveConnector(token).then((resolved) => {
      if (!resolved) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
        return;
      }
      if (url.pathname === "/v1/tunnel/connect") {
        wss.handleUpgrade(request, socket, head, (ws) => {
          const previous = connectors.get(resolved.hostname);
          connectors.set(resolved.hostname, {
            tunnelId: resolved.tunnelId,
            hostname: resolved.hostname,
            socket: ws,
          });
          inactiveSince.delete(resolved.tunnelId);
          previous?.socket.close(4000, "replaced by a newer connector");
          const hello: RelayTunnelControlMessage = {
            type: "hello",
            hostname: resolved.hostname,
            origin: resolved.origin,
          };
          ws.send(JSON.stringify(hello));
          const ping = setInterval(() => ws.ping(), PING_INTERVAL_MS);
          ws.on("close", () => {
            clearInterval(ping);
            if (connectors.get(resolved.hostname)?.socket === ws) {
              connectors.delete(resolved.hostname);
              inactiveSince.set(resolved.tunnelId, nowIso());
            }
          });
          ws.on("error", () => ws.terminate());
        });
        return;
      }
      const streamMatch = /^\/v1\/tunnel\/data\/([A-Za-z0-9_-]{16,64})$/u.exec(url.pathname);
      const stream = streamMatch ? pending.get(streamMatch[1]!) : undefined;
      if (!stream || stream.tunnelId !== resolved.tunnelId) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
        return;
      }
      pending.delete(streamMatch![1]!);
      clearTimeout(stream.timer);
      wss.handleUpgrade(request, socket, head, (ws) => {
        pipeSocketToWebSocket(stream.client, ws, stream.head);
        stream.client.resume();
      });
    });
  });

  const publicServer = NodeNet.createServer({ pauseOnConnect: false }, (client) => {
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const host = readRequestHost(head);
      if (host === null) {
        if (head.length > MAX_HEAD_BYTES)
          writeStatus(client, "431 Request Header Fields Too Large", "");
        return;
      }
      client.off("data", onData);
      client.pause();
      const connector = connectors.get(host);
      if (!connector) {
        writeStatus(
          client,
          "502 Bad Gateway",
          "This computer is not connected to its Neko Connect relay right now.\n",
        );
        return;
      }
      const id = NodeCrypto.randomBytes(18).toString("base64url");
      pending.set(id, {
        tunnelId: connector.tunnelId,
        client,
        head,
        timer: setTimeout(() => {
          pending.delete(id);
          writeStatus(client, "504 Gateway Timeout", "The computer did not answer in time.\n");
        }, OPEN_STREAM_TIMEOUT_MS),
      });
      const open: RelayTunnelControlMessage = { type: "open", id };
      connector.socket.send(JSON.stringify(open));
    };
    client.on("data", onData);
    client.on("error", () => client.destroy());
  });

  const listen = (server: NodeNet.Server, port: number) =>
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(port, options.host, () => resume(Effect.void));
    });
  yield* listen(control, options.controlPort);
  yield* listen(publicServer, options.publicPort);
  yield* Scope.addFinalizer(
    yield* Effect.scope,
    Effect.sync(() => {
      for (const connector of connectors.values()) connector.socket.terminate();
      wss.close();
      control.close();
      publicServer.close();
    }),
  );

  const tunnelFor = (tunnelId: string): ManagedEndpointTunnel => {
    const name = relayTunnelNameForId(tunnelId);
    const connected = [...connectors.values()].some((entry) => entry.tunnelId === tunnelId);
    return {
      id: tunnelId,
      name,
      status: connected ? "healthy" : "inactive",
      createdAt: createdAt.get(tunnelId) ?? null,
      connsInactiveAt: connected ? null : (inactiveSince.get(tunnelId) ?? null),
      deletedAt: null,
    };
  };

  const loadAllocation = (tunnelId: string) => {
    const name = relayTunnelNameForId(tunnelId);
    return name === null
      ? Effect.succeed(null)
      : options.lookupTunnel(name).pipe(Effect.orElseSucceed(() => null));
  };

  const tunnelClient = ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      relayTunnelNameForId(tunnelId) === null
        ? Effect.fail(tunnelError("get", tunnelId, notFound))
        : Effect.succeed(tunnelFor(tunnelId)),
    // Released tunnels are found again by name, which is fine: ids are derived from names.
    list: (request) =>
      Effect.succeed({
        result: request.name === undefined ? [] : [tunnelFor(relayTunnelIdForName(request.name))],
      }),
    create: Effect.fn("RelayTunnel.create")(function* (request) {
      const tunnelId = relayTunnelIdForName(request.name);
      createdAt.set(tunnelId, DateTime.formatIso(yield* DateTime.now));
      return tunnelFor(tunnelId);
    }),
    // Routing comes from the allocation, which the provider records after configuring.
    putConfiguration: () => Effect.void,
    getConfiguration: (tunnelId) =>
      loadAllocation(tunnelId).pipe(
        Effect.map((allocation) => ({
          ingress:
            allocation?.origin && allocation.tunnelId === tunnelId
              ? [
                  {
                    hostname: allocation.hostname,
                    service: formatOriginService(allocation.origin),
                  },
                  { service: "http_status:404" },
                ]
              : [],
        })),
      ),
    getToken: (tunnelId) => Effect.succeed(relayTunnelToken(options.secret, tunnelId)),
    delete: (tunnelId) => Effect.sync(() => disconnect(tunnelId)),
    disconnect: (tunnelId) => Effect.sync(() => disconnect(tunnelId)),
  });

  // Tunnel hostnames resolve through one wildcard record the operator creates once.
  const dnsClient = ManagedEndpointDnsClient.of({
    listRecords: () => Effect.succeed([]),
    createRecord: (request) => Effect.succeed({ id: `relay-tunnel:${request.name}` }),
    updateRecord: () => Effect.void,
    deleteRecord: () => Effect.void,
  });

  return { tunnelClient, dnsClient };
});
