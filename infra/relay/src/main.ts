// @effect-diagnostics nodeBuiltinImport:off -- Boot reads and writes the signing key file and opens the HTTP listener.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as PgClient from "@effect/sql-pg/PgClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { RelayApi } from "@t3tools/contracts/relay";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { eq } from "drizzle-orm";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

import * as Accounts from "./accounts/Accounts.ts";
import * as AccountsApi from "./accounts/AccountsApi.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as CloudflareApi from "./cloudflare/CloudflareApi.ts";
import * as RelayConfiguration from "./Config.ts";
import * as RelayDb from "./db.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as RelayTunnel from "./environments/RelayTunnel.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as RelayHttpApi from "./http/Api.ts";
import { relayManagedEndpointAllocations } from "./persistence/schema.ts";
import { DeliveryQueueSendError } from "./agentActivity/DeliveryQueue.ts";
import * as WebCrypto from "./WebCrypto.ts";

const FCM_MAX_ATTEMPTS = 5;
const FCM_RETRY_DELAY = "30 seconds";
const SWEEP_INTERVAL = "5 minutes";

const optionalString = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.map((value) => Option.filter(value, (text) => text.trim().length > 0)),
    Config.map(Option.getOrUndefined),
  );

const settingsConfig = Config.all({
  publicUrl: Config.String("RELAY_PUBLIC_URL"),
  port: Config.Port("PORT").pipe(Config.withDefault(8080)),
  host: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
  databaseUrl: Config.Redacted("DATABASE_URL"),
  dataDir: Config.String("RELAY_DATA_DIR").pipe(Config.withDefault("/data")),
  cloudflareApiToken: Config.option(Config.Redacted("CLOUDFLARE_API_TOKEN")),
  cloudflareAccountId: optionalString("CLOUDFLARE_ACCOUNT_ID"),
  cloudflareZoneId: optionalString("CLOUDFLARE_ZONE_ID"),
  tunnelDomain: optionalString("RELAY_TUNNEL_DOMAIN"),
  tunnelNamespace: Config.String("RELAY_TUNNEL_NAMESPACE").pipe(Config.withDefault("nekocode")),
  fallbackTunnel: Config.Boolean("RELAY_FALLBACK_TUNNEL").pipe(Config.withDefault(true)),
  tunnelControlPort: Config.Port("RELAY_TUNNEL_CONTROL_PORT").pipe(Config.withDefault(8081)),
  tunnelPublicPort: Config.Port("RELAY_TUNNEL_PUBLIC_PORT").pipe(Config.withDefault(8082)),
  defaultTunnelLimit: Config.Int("RELAY_DEFAULT_TUNNEL_LIMIT").pipe(Config.withDefault(3)),
  fcmServiceAccount: Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
  cleanupMode: RelayConfiguration.managedEndpointCleanupModeConfig,
});

/** The signing key is generated on first boot and kept in the data directory, so tokens survive restarts. */
const loadSigningKeys = (dataDir: string) =>
  Effect.sync(() => {
    const privatePath = NodePath.join(dataDir, "signing-key.pem");
    const publicPath = NodePath.join(dataDir, "signing-key.pub.pem");
    if (!NodeFS.existsSync(privatePath) || !NodeFS.existsSync(publicPath)) {
      NodeFS.mkdirSync(dataDir, { recursive: true });
      const pair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      NodeFS.writeFileSync(privatePath, pair.privateKey, { mode: 0o600 });
      NodeFS.writeFileSync(publicPath, pair.publicKey, { mode: 0o644 });
    }
    return {
      privateKey: Redacted.make(NodeFS.readFileSync(privatePath, "utf8")),
      publicKey: NodeFS.readFileSync(publicPath, "utf8"),
    };
  });

/** HMAC secret for relay-tunnel connector tokens; kept beside the signing key. */
const loadTunnelSecret = (dataDir: string) =>
  Effect.sync(() => {
    const secretPath = NodePath.join(dataDir, "tunnel-secret");
    if (!NodeFS.existsSync(secretPath)) {
      NodeFS.mkdirSync(dataDir, { recursive: true });
      NodeFS.writeFileSync(secretPath, NodeCrypto.randomBytes(32).toString("base64url"), {
        mode: 0o600,
      });
    }
    return Buffer.from(NodeFS.readFileSync(secretPath, "utf8").trim(), "base64url");
  });

const migrationsFolder = NodeURL.fileURLToPath(new URL("../migrations/postgres", import.meta.url));

/** Fixed window per key; the relay runs as one process, so memory is the whole picture. */
const makeWindowLimiter = (limit: number, periodSeconds: number) => {
  const windows = new Map<string, { startedAt: number; count: number }>();
  return (key: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const current = windows.get(key);
        if (!current || now - current.startedAt >= periodSeconds * 1000) {
          if (windows.size > 50_000) windows.clear();
          windows.set(key, { startedAt: now, count: 1 });
          return true;
        }
        current.count += 1;
        return current.count <= limit;
      }),
    );
};

const program = Effect.gen(function* () {
  const settings = yield* settingsConfig;
  const relayIssuer = new URL(settings.publicUrl).origin;
  const keys = yield* loadSigningKeys(settings.dataDir);

  const cloudflareSettings =
    Option.isSome(settings.cloudflareApiToken) &&
    settings.cloudflareAccountId &&
    settings.cloudflareZoneId &&
    settings.tunnelDomain
      ? {
          apiToken: settings.cloudflareApiToken.value,
          accountId: settings.cloudflareAccountId,
          zoneId: settings.cloudflareZoneId,
        }
      : undefined;
  const cloudflare = cloudflareSettings !== undefined;
  // The relay's own tunnel stands in only when no Cloudflare account is configured.
  const relayTunnel = !cloudflare && settings.fallbackTunnel && Boolean(settings.tunnelDomain);
  if (!cloudflare) {
    yield* Effect.logWarning(
      relayTunnel
        ? "Cloudflare tunnels are off; computers connect through the relay's own WebSocket tunnel"
        : "Tunnels are off: set RELAY_TUNNEL_DOMAIN, and the CLOUDFLARE_* variables to use Cloudflare tunnels",
    );
  }
  const tunnelsEnabled = cloudflare || relayTunnel;

  const configuration = RelayConfiguration.RelayConfiguration.of({
    relayIssuer,
    apns: null,
    ...(Option.isSome(settings.fcmServiceAccount)
      ? { fcmServiceAccount: settings.fcmServiceAccount.value }
      : {}),
    // APNs jobs are dropped before signing matters; the secret only has to exist.
    apnsDeliveryJobSigningSecret: Redacted.make(NodeCrypto.randomBytes(32).toString("base64url")),
    cloudMintPrivateKey: keys.privateKey,
    cloudMintPublicKey: keys.publicKey,
    managedEndpointBaseDomain: tunnelsEnabled ? settings.tunnelDomain : undefined,
    managedEndpointNamespace: tunnelsEnabled ? settings.tunnelNamespace : undefined,
    managedEndpointCleanupMode: settings.cleanupMode,
    fallbackTunnelEnabled: settings.fallbackTunnel,
    defaultManagedTunnelLimit: settings.defaultTunnelLimit,
  });

  const pg = yield* Layer.build(
    PgClient.layer({ url: settings.databaseUrl, transformJson: false }),
  );
  const db = yield* PgDrizzle.makeWithDefaults().pipe(Effect.provideContext(pg));
  yield* migrate(db, { migrationsFolder, migrationsTable: "relay_migrations" });
  yield* Effect.logInfo("Relay database is up to date");

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const fcmQueue = yield* Queue.unbounded<FcmDeliveryQueueConsumer.FcmQueueMessage>();
  let fcmMessageCounter = 0;
  const enqueueFcm = (body: unknown, attempts: number) =>
    Queue.offer(fcmQueue, {
      id: `fcm-${++fcmMessageCounter}`,
      body,
      ack: () => {},
      retry: () => {
        if (attempts + 1 >= FCM_MAX_ATTEMPTS) return;
        runFork(Effect.sleep(FCM_RETRY_DELAY).pipe(Effect.andThen(enqueueFcm(body, attempts + 1))));
      },
    });

  const allowHook = makeWindowLimiter(
    HookForwarder.RELAY_HOOK_RATE_LIMIT.limit,
    HookForwarder.RELAY_HOOK_RATE_LIMIT.periodSeconds,
  );
  const allowEndpoint = makeWindowLimiter(
    HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.limit,
    HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.periodSeconds,
  );

  const layerWebCrypto = Layer.mergeAll(
    Digest.layerWebCrypto,
    Mac.layerWebCrypto,
    Signature.layerWebCrypto,
  ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

  // Held webhooks need durable per-endpoint storage; until the relay has it, nothing is held.
  const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
    hold: Effect.fn("HookInbox.hold")(function* () {
      return yield* Effect.succeed(false);
    }),
    wake: Effect.fn("HookInbox.wake")(function* () {
      return yield* Effect.succeed(false);
    }),
    clear: Effect.fn("HookInbox.clear")(function* () {}),
  });

  const relayTunnelConnectUrl = `${relayIssuer.replace(/^http/u, "ws")}/v1/tunnel`;
  const findAllocation = (column: "hostname" | "tunnelName", value: string) =>
    db
      .select({
        hostname: relayManagedEndpointAllocations.hostname,
        tunnelId: relayManagedEndpointAllocations.tunnelId,
        tunnelReleasedAt: relayManagedEndpointAllocations.tunnelReleasedAt,
        origin: relayManagedEndpointAllocations.origin,
      })
      .from(relayManagedEndpointAllocations)
      .where(eq(relayManagedEndpointAllocations[column], value))
      .limit(1)
      .pipe(Effect.map((rows) => rows[0] ?? null));
  const layerManagedEndpoints = relayTunnel
    ? ManagedEndpointProvider.layerRelayTunnel(
        yield* RelayTunnel.make({
          secret: yield* loadTunnelSecret(settings.dataDir),
          host: settings.host,
          controlPort: settings.tunnelControlPort,
          publicPort: settings.tunnelPublicPort,
          lookupTunnel: (tunnelName) => findAllocation("tunnelName", tunnelName),
          hostnameExists: (hostname) =>
            findAllocation("hostname", hostname).pipe(Effect.map((row) => row !== null)),
        }),
        relayTunnelConnectUrl,
      )
    : ManagedEndpointProvider.layerCloudflareApi(
        yield* CloudflareApi.make(cloudflareSettings).pipe(Effect.provide(FetchHttpClient.layer)),
      );

  const layerFoundation = Layer.empty.pipe(
    Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
    Layer.provideMerge(ApnsDeliveryQueue.layerDisabled),
    Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer, layerHookInbox)),
    Layer.provideMerge(EnvironmentCredentials.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        CloudflareApiPause.layer,
        EnvironmentLinks.layer,
        ManagedEndpointAllocations.layer,
        ManagedTunnelLimits.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, Accounts.layer)),
    Layer.provideMerge(DeliveryAttempts.layer),
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
    Layer.provideMerge(
      RelayDb.RelayTransactions.layer.pipe(Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db))),
    ),
    Layer.provideMerge(RelayConfiguration.layer(configuration)),
    Layer.provideMerge(layerWebCrypto),
    Layer.provideMerge(FetchHttpClient.layer),
  );

  const layerRuntime = Layer.empty.pipe(
    Layer.provideMerge(MobileRegistrations.layer),
    Layer.provideMerge(AgentActivityPublisher.layer),
    Layer.provideMerge(EnvironmentConnector.layer),
    Layer.provideMerge(EnvironmentLinker.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        EnvironmentPublishSignatures.layer,
        ManagedEndpointReaper.layer,
        HeldHooks.layer,
      ),
    ),
    Layer.provideMerge(layerManagedEndpoints),
    Layer.provideMerge(DpopProofs.layer),
    Layer.provideMerge(ApnsDeliveries.layer),
    Layer.provideMerge(
      FcmDeliveries.layer.pipe(
        Layer.provide(
          Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
            send: Effect.fn("FcmDeliveryQueueSender.send")(function* (body) {
              yield* enqueueFcm(body, 0).pipe(
                Effect.catchCause((cause) =>
                  Effect.fail(
                    new DeliveryQueueSendError({ queue: "fcm", cause: Cause.squash(cause) }),
                  ),
                ),
              );
            }),
          }),
        ),
        Layer.provideMerge(
          FcmClient.layer.pipe(
            Layer.provide(FcmAssertionSigner.layer),
            Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
          ),
        ),
      ),
    ),
    Layer.provideMerge(layerFoundation),
  );

  const runtime = yield* Layer.build(layerRuntime);
  const provideRuntime = Effect.provideContext(runtime);

  yield* Queue.take(fcmQueue).pipe(
    Effect.flatMap((message) => FcmDeliveryQueueConsumer.processMessage(message)),
    Effect.catchCause((cause) => Effect.logWarning("FCM delivery worker failed", { cause })),
    Effect.forever,
    provideRuntime,
    Effect.forkScoped,
  );

  const logSweepFailure = (what: string) => (cause: Cause.Cause<unknown>) =>
    Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning(what, { cause });
  const sweep = Effect.all(
    [
      DpopProofs.DpopProofReplay.pipe(
        Effect.flatMap((proofs) => proofs.pruneExpired),
        Effect.andThen(
          Effect.all([AgentActivityRows.AgentActivityRows, DateTime.now]).pipe(
            Effect.flatMap(([rows, now]) =>
              rows.pruneTerminal({
                updatedBefore: DateTime.formatIso(DateTime.subtract(now, { minutes: 30 })),
              }),
            ),
          ),
        ),
        Effect.andThen(
          DeliveryAttempts.DeliveryAttempts.pipe(
            Effect.flatMap((attempts) => attempts.pruneExpired),
          ),
        ),
        Effect.catchCause(logSweepFailure("Failed to prune expired relay state")),
      ),
      ManagedEndpointReaper.ManagedEndpointReaper.pipe(
        Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
        Effect.catchCause(logSweepFailure("Failed to clean up inactive managed tunnels")),
      ),
      AgentActivityPublisher.AgentActivityPublisher.pipe(
        Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
        Effect.catchCause(logSweepFailure("Failed to end idle live activities")),
      ),
    ],
    { concurrency: 3, discard: true },
  );
  yield* sweep.pipe(
    Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
    provideRuntime,
    Effect.forkScoped,
  );

  const layerApp = Layer.mergeAll(
    RelayHttpApi.layerHealthApi,
    RelayHttpApi.layerMetadataApi,
    RelayHttpApi.layerMobileApi,
    RelayHttpApi.layerClientApi,
    RelayHttpApi.layerTokenApi,
    RelayHttpApi.layerDpopClientApi,
    RelayHttpApi.layerServerApi,
    AccountsApi.layerAccountsApi,
    AccountsApi.layerAccountMeApi,
    AccountsApi.layerAccountAdminApi,
    HookForwarder.layerApi.pipe(
      Layer.provide(HookForwarder.layer),
      Layer.provide(
        Layer.succeed(HookForwarder.HookRateLimiter, {
          allowHook,
          allowEndpoint,
        }),
      ),
    ),
  ).pipe(
    Layer.provideMerge(RelayHttpApi.layerClientAuth),
    Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
    Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
    Layer.provide(Layer.succeedContext(runtime)),
  );

  const layerRoutes = Layer.merge(
    Layer.mergeAll(
      HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(layerApp),
      ),
      RelayHttpApi.layerDocsRedirectRoute,
    ).pipe(Layer.provide([Etag.layerWeak, RelayHttpApi.layerCors])),
    RelayHttpApi.layerNotFoundRoute,
  );

  yield* Layer.launch(
    HttpRouter.serve(layerRoutes, { routerConfig: RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG }).pipe(
      Layer.provide(Layer.succeedContext(runtime)),
      Layer.provide(
        NodeHttpServer.layer(() => NodeHttp.createServer(), {
          host: settings.host,
          port: settings.port,
          // The fallback tunnel carries host traffic over long-lived WebSockets.
          websocket: { perMessageDeflate: false },
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);
  yield* Effect.logInfo("nekocode relay listening", {
    url: relayIssuer,
    port: settings.port,
    cloudflareTunnels: cloudflare,
    relayTunnel,
  });
  return yield* Effect.never;
});

NodeRuntime.runMain(Effect.scoped(program));
