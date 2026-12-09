// @effect-diagnostics nodeBuiltinImport:off -- The test drives the tunnel with real sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { WebSocket, WebSocketServer } from "ws";

import * as RelayTunnel from "./RelayTunnel.ts";

const secret = new Uint8Array(32).fill(7);
const tunnelName = "nekocode-abc";
const tunnelId = RelayTunnel.relayTunnelIdForName(tunnelName);
const hostname = "abc.tunnel.test";

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );

const freePort = async () => {
  const server = NodeNet.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/** A minimal host: the same protocol the server's RelayTunnelConnection speaks. */
const connectHost = (controlUrl: string, token: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const control = new WebSocket(`${controlUrl}/connect`, [
      RelayTunnel.RELAY_TUNNEL_SUBPROTOCOL,
      token,
    ]);
    control.on("error", reject);
    control.on("unexpected-response", (_request, response) =>
      reject(new Error(`status ${response.statusCode}`)),
    );
    control.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as RelayTunnel.RelayTunnelControlMessage;
      if (message.type === "hello") {
        resolve(control);
        return;
      }
      const data = new WebSocket(`${controlUrl}/data/${message.id}`, [
        RelayTunnel.RELAY_TUNNEL_SUBPROTOCOL,
        token,
      ]);
      const socket = NodeNet.connect(originPort, "127.0.0.1");
      data.on("message", (chunk) => socket.write(chunk as Buffer));
      socket.on("data", (chunk) => data.send(chunk));
      socket.on("close", () => data.close());
      data.on("close", () => socket.end());
    });
  });

let originPort = 0;

const request = (port: number, host: string, body: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = NodeHttp.request(
      { host: "127.0.0.1", port, path: "/api/x", method: "POST", headers: { host }, agent: false },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });

describe("RelayTunnel", () => {
  it("signs connector tokens per tunnel", () => {
    const token = RelayTunnel.relayTunnelToken(secret, tunnelId);
    assert.strictEqual(RelayTunnel.verifyRelayTunnelToken(secret, token), tunnelId);
    assert.isNull(RelayTunnel.verifyRelayTunnelToken(new Uint8Array(32), token));
    assert.isNull(RelayTunnel.verifyRelayTunnelToken(secret, `${tunnelId}.forged`));
    assert.strictEqual(RelayTunnel.relayTunnelNameForId(tunnelId), tunnelName);
  });

  it("routes a connection by the Host of its first request", () => {
    assert.strictEqual(
      RelayTunnel.readRequestHost(
        Buffer.from("GET / HTTP/1.1\r\nHost: ABC.Tunnel.Test:443\r\n\r\n"),
      ),
      hostname,
    );
    assert.isNull(RelayTunnel.readRequestHost(Buffer.from("GET / HTTP/1.1\r\nHost: abc")));
  });

  it.live("carries HTTP requests to the connected host and refuses unknown hosts", () =>
    Effect.gen(function* () {
      const origin = NodeHttp.createServer((req, res) => {
        let bytes = 0;
        req.on("data", (chunk: Buffer) => (bytes += chunk.length));
        req.on("end", () => res.end(`${req.headers.host} ${bytes}`));
      });
      const echo = new WebSocketServer({ server: origin });
      echo.on("connection", (ws) => ws.on("message", (data) => ws.send(`echo:${data}`)));
      originPort = yield* Effect.promise(() => listen(origin));
      yield* Effect.addFinalizer(() => Effect.sync(() => origin.close()));
      const controlPort = yield* Effect.promise(freePort);
      const publicPort = yield* Effect.promise(freePort);

      yield* RelayTunnel.make({
        secret,
        host: "127.0.0.1",
        controlPort,
        publicPort,
        lookupTunnel: (name) =>
          Effect.succeed(
            name === tunnelName
              ? {
                  hostname,
                  tunnelId,
                  tunnelReleasedAt: null,
                  origin: { localHttpHost: "127.0.0.1", localHttpPort: originPort },
                }
              : null,
          ),
        hostnameExists: (candidate) => Effect.succeed(candidate === hostname),
      });
      const controlUrl = `ws://127.0.0.1:${controlPort}/v1/tunnel`;

      const refused = yield* Effect.promise(() =>
        connectHost(controlUrl, `${tunnelId}.forged`).then(
          () => "connected",
          (error: Error) => error.message,
        ),
      );
      assert.strictEqual(refused, "status 401");

      const control = yield* Effect.promise(() =>
        connectHost(controlUrl, RelayTunnel.relayTunnelToken(secret, tunnelId)),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => control.close()));

      const ask = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${controlPort}/v1/tunnel/ask?domain=${hostname}`),
      );
      assert.strictEqual(ask.status, 200);

      const body = "x".repeat(2 * 1024 * 1024);
      const answered = yield* Effect.promise(() => request(publicPort, hostname, body));
      assert.deepStrictEqual(answered, { status: 200, body: `${hostname} ${body.length}` });

      const echoed = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${publicPort}/ws`, {
              headers: { host: hostname },
            });
            ws.on("open", () => ws.send("ping"));
            ws.on("message", (data) => {
              resolve(String(data));
              ws.close();
            });
            ws.on("error", reject);
          }),
      );
      assert.strictEqual(echoed, "echo:ping");

      const unknown = yield* Effect.promise(() => request(publicPort, "other.tunnel.test", ""));
      assert.strictEqual(unknown.status, 502);
    }).pipe(Effect.scoped),
  );
});
