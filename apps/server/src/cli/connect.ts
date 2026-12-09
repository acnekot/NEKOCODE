import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentConnectReachability,
  formatConnectReachable,
  type RelayClientInstallProgressEvent,
  type RelayClientInstallProgressStage,
} from "@t3tools/contracts";
import { RelayOkResponse } from "@t3tools/contracts/relay";
import * as RelayClient from "@t3tools/shared/relayClient";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as References from "effect/References";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import { formatReachabilityFailure } from "../cloud/ConnectReachability.ts";
import { filterRelayResponse } from "../cloud/relayResponse.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { defaultRelayUrlConfig } from "../cloud/publicConfig.ts";
import * as RelayTracing from "../cloud/relayTracing.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

export const relayLoginFlags = {
  relay: Flag.String("relay").pipe(
    Flag.withDescription("The relay to sign in to, e.g. https://relay.example.com."),
    Flag.optional,
  ),
  username: Flag.String("username").pipe(
    Flag.withDescription("Relay account username. Prompted when omitted."),
    Flag.optional,
  ),
  register: Flag.Boolean("register").pipe(
    Flag.withDescription("Create the account on the relay instead of signing in."),
    Flag.withDefault(false),
  ),
  invite: Flag.String("invite").pipe(
    Flag.withDescription("Invite code, when the relay requires one to register."),
    Flag.optional,
  ),
} as const;

export interface RelayLoginOptions {
  readonly relay: Option.Option<string>;
  readonly username: Option.Option<string>;
  readonly register: boolean;
  readonly invite: Option.Option<string>;
}

/** Non-interactive sign-in, for scripts and services: the same values the prompts ask for. */
const relayLoginEnvConfig = Config.all({
  username: Config.NonEmptyString("T3CODE_RELAY_USERNAME").pipe(Config.option),
  password: Config.Redacted("T3CODE_RELAY_PASSWORD").pipe(Config.option),
});

const promptText = (message: string, initial?: string) =>
  Prompt.run(Prompt.String({ message, ...(initial ? { default: initial } : {}) }));

const RelayInfoResponse = Schema.Struct({
  registrationMode: Schema.String,
  initialized: Schema.Boolean,
  cloudflareTunnels: Schema.optionalKey(Schema.Boolean),
  fallbackTunnel: Schema.optionalKey(Schema.Boolean),
});

const fetchRelayInfo = Effect.fn("cloud.cli.relay_info")(function* (relayUrl: string) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  return yield* httpClient
    .get(`${relayUrl}/v1/accounts/info`)
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(RelayInfoResponse)),
      Effect.timeout(Duration.seconds(10)),
      Effect.option,
    );
});

/** Whether the relay has no account yet; the first one to register becomes its administrator. */
const relayNeedsFirstAccount = (relayUrl: string) =>
  fetchRelayInfo(relayUrl).pipe(
    Effect.map((info) => Option.isSome(info) && !info.value.initialized),
  );

/** cloudflared is only needed when the relay hands out Cloudflare tunnels; unknown relays assume it is. */
const relayNeedsCloudflared = Effect.fn("cloud.cli.relay_needs_cloudflared")(function* () {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const stored = yield* tokens.peek.pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(stored)) return true;
  const info = yield* fetchRelayInfo(stored.value.relayUrl);
  return !(
    Option.isSome(info) &&
    info.value.cloudflareTunnels === false &&
    info.value.fallbackTunnel === true
  );
});

export class CloudCliLoginInputError extends Schema.TaggedError<CloudCliLoginInputError>()(
  "CloudCliLoginInputError",
  { missing: Schema.Literals(["relay", "username", "password"]) },
) {
  override get message(): string {
    switch (this.missing) {
      case "relay":
        return "No relay to sign in to. Pass --relay https://relay.example.com or set T3CODE_RELAY_URL.";
      case "username":
        return "No relay username. Pass --username or set T3CODE_RELAY_USERNAME.";
      case "password":
        return "No relay password. Run this in a terminal to be asked for it, or set T3CODE_RELAY_PASSWORD.";
    }
  }
}

const isRefusedSignIn = Schema.is(
  Schema.Union([
    CloudCliLoginInputError,
    CliTokenManager.CloudCliAuthorizationError,
    CliTokenManager.CloudCliRelayUrlError,
  ]),
);

const interactiveTerminal = () => process.stdin.isTTY === true && process.stdout.isTTY === true;

const authorizeCli = Effect.fn("cloud.cli.authorize")(
  function* (options: RelayLoginOptions) {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const explicit =
      Option.isSome(options.relay) || Option.isSome(options.username) || options.register;
    const stored = yield* tokens.peek.pipe(Effect.orElseSucceed(() => Option.none()));
    if (!explicit) {
      const existing = yield* tokens.getExisting.pipe(
        Effect.catchTags({
          CloudCliCredentialRefreshError: (error) =>
            error.requiresLogin
              ? Console.log("Neko Connect sign-in expired. Sign in again.").pipe(
                  Effect.as(Option.none<CliTokenManager.PersistedToken>()),
                )
              : Effect.fail(error),
        }),
      );
      if (Option.isSome(existing)) {
        return existing.value.identity;
      }
    }

    const interactive = interactiveTerminal();
    const env = yield* relayLoginEnvConfig;
    const envRelay = yield* defaultRelayUrlConfig;
    const suggestedRelay = Option.getOrUndefined(
      Option.orElse(
        Option.map(stored, (token) => token.relayUrl),
        () => envRelay,
      ),
    );

    const relayUrl = Option.isSome(options.relay)
      ? options.relay.value
      : interactive
        ? yield* promptText("Relay address", suggestedRelay)
        : suggestedRelay;
    if (!relayUrl) return yield* new CloudCliLoginInputError({ missing: "relay" });

    const firstAccount = yield* relayNeedsFirstAccount(relayUrl.trim().replace(/\/+$/, ""));
    if (firstAccount) {
      yield* Console.log(
        "This relay has no accounts yet. The account you create now becomes its administrator.",
      );
    }
    const register = options.register || firstAccount;

    const username = Option.isSome(options.username)
      ? options.username.value
      : Option.isSome(env.username)
        ? env.username.value
        : interactive
          ? yield* promptText(
              "Username",
              Option.getOrUndefined(Option.map(stored, (token) => token.identity)),
            )
          : undefined;
    if (!username) return yield* new CloudCliLoginInputError({ missing: "username" });

    const password = Option.isSome(env.password)
      ? Redacted.value(env.password.value)
      : interactive
        ? Redacted.value(yield* Prompt.run(Prompt.Password({ message: "Password" })))
        : undefined;
    if (!password) return yield* new CloudCliLoginInputError({ missing: "password" });

    const token = yield* tokens.login({
      relayUrl,
      username,
      password,
      label: "t3 CLI",
      ...(register
        ? { register: Option.isSome(options.invite) ? { inviteCode: options.invite.value } : {} }
        : {}),
    });
    return token.identity;
  },
  Effect.catchIf(
    isRefusedSignIn,
    // A refused sign-in is an expected outcome: print its message, not a stack.
    (error) => Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
  ),
);

function bytesToString(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

interface CloudCliStatus {
  readonly desired: boolean;
  readonly authenticated: boolean;
  readonly linked: boolean;
  readonly revoked: boolean;
  readonly cloudUserId: string | null;
  readonly relayUrl: string | null;
  readonly publishAgentActivity: boolean;
  readonly relayClient: RelayClient.RelayClientStatus;
  readonly linkMode: CliState.CliDesiredLinkMode;
  /** `null` when no server answered the live check, or none ran because no tunnel is wanted. */
  readonly reachability: EnvironmentConnectReachability | null;
}

function formatRelayClientStatus(executable: RelayClient.RelayClientStatus): ReadonlyArray<string> {
  switch (executable.status) {
    case "available": {
      const source =
        executable.source === "path"
          ? "PATH"
          : executable.source === "managed"
            ? "managed install"
            : "configured override";
      return [
        `  Relay client: available via ${source}`,
        `    Path: ${executable.executablePath}`,
        `    Version: ${executable.version}`,
      ];
    }
    case "missing":
      return ["  Relay client: not installed"];
    case "unsupported":
      return [
        `  Relay client: unsupported on ${executable.platform}-${executable.arch}`,
        `    Managed version: ${executable.version}`,
      ];
  }
}

function formatCloudStatus(
  status: CloudCliStatus,
  commands: { readonly link: string; readonly serviceStatus: string },
  options?: { readonly json?: boolean },
): string {
  if (options?.json) {
    return JSON.stringify(status, null, 2);
  }

  const provisioned = status.revoked
    ? "removed from Neko Connect"
    : status.linked
      ? "provisioned"
      : status.desired && status.authenticated
        ? "pending server startup"
        : "not provisioned";
  const publishOnly = status.desired && status.linkMode === "publish_only";
  // An app-made link needs no CLI credential once provisioned.
  const nextStep =
    status.desired && status.linked && !status.revoked
      ? undefined
      : !status.authenticated
        ? `Run \`${commands.link}\` to authorize and enable Neko Connect.`
        : status.revoked
          ? `Run \`${commands.link}\` to link this environment again.`
          : !status.desired
            ? `Run \`${commands.link}\` to enable Neko Connect.`
            : publishOnly
              ? "Start T3 to provision the environment link."
              : "Start T3 to provision the environment link and launch its managed tunnel.";

  return [
    "Neko Connect",
    `  Exposure: ${publishOnly ? "publish-only" : status.desired ? "enabled" : "disabled"}`,
    `  Authorization: ${status.authenticated ? "stored credential" : "missing"}`,
    `  Environment link: ${provisioned}`,
    `  Relay: ${status.relayUrl ?? "not provisioned"}`,
    `  Publish agent activity: ${status.publishAgentActivity ? "enabled" : "disabled"}`,
    ...formatRelayClientStatus(status.relayClient),
    ...(!status.desired
      ? []
      : publishOnly
        ? [
            "",
            "This link only publishes agent activity. Remote access through Neko Connect is off, so other devices need their own route to this machine, such as LAN or Tailscale.",
          ]
        : status.reachability === null
          ? [
              "",
              `No running server answered, so reachability was not checked. Check the background service with \`${commands.serviceStatus}\`.`,
            ]
          : status.reachability.status === "reachable"
            ? [
                "",
                `✓ Other devices can reach this machine · ${formatConnectReachable(status.reachability)}`,
              ]
            : ["", formatReachabilityFailure(status.reachability)]),
    ...(nextStep ? ["", `Next: ${nextStep}`] : []),
  ].join("\n");
}

const CLOUD_CLI_LIVE_SERVER_TIMEOUT = Duration.seconds(5);

const confirmRelayClientInstall = (version: string) =>
  Prompt.run(
    Prompt.Confirm({
      message: `The cloudflared relay client is required for Neko Connect. Download and install version ${version}?`,
      initial: false,
    }),
  );

function relayClientInstallProgressMessage(stage: RelayClientInstallProgressStage): string {
  switch (stage) {
    case "checking":
      return "Checking existing installation";
    case "waiting_for_lock":
      return "Waiting for installation lock";
    case "downloading":
      return "Downloading";
    case "verifying":
      return "Verifying download";
    case "installing":
      return "Installing";
    case "validating":
      return "Validating executable";
    case "activating":
      return "Activating installation";
  }
}

const reportRelayClientInstallProgress = (event: RelayClientInstallProgressEvent) =>
  event.type === "progress"
    ? Console.log(`Relay client: ${relayClientInstallProgressMessage(event.stage)}...`)
    : Effect.void;

export const acquireRelayClientForLink = Effect.fn("cloud.cli.acquire_relay_client_for_link")(
  function* <ConfirmError, ConfirmContext>(
    relayClient: RelayClient.RelayClient["Service"],
    confirmInstall: (version: string) => Effect.Effect<boolean, ConfirmError, ConfirmContext>,
    reportProgress: (event: RelayClientInstallProgressEvent) => Effect.Effect<void>,
  ) {
    const executable = yield* relayClient.resolve;
    if (executable.status === "available") {
      return Option.some(executable);
    }
    if (executable.status === "unsupported") {
      return Option.some(yield* relayClient.installWithProgress(reportProgress));
    }
    if (!(yield* confirmInstall(executable.version))) {
      return Option.none();
    }
    return Option.some(yield* relayClient.installWithProgress(reportProgress));
  },
);

type LiveCloudActionResult =
  | { readonly status: "not-running" }
  | { readonly status: "server-gone" }
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly cause: Cause.Cause<unknown> };

const runLiveCloudUnlink = Effect.fn("cloud.cli.run_live_unlink")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const runtimeState = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return { status: "not-running" } satisfies LiveCloudActionResult;
  }
  // A killed server leaves its record behind, and another process may own its port by now.
  if (!isProcessAlive(runtimeState.value.pid)) {
    return { status: "server-gone" } satisfies LiveCloudActionResult;
  }

  const result = yield* Effect.exit(
    RunningServer.serverClient(runtimeState.value.origin, [AuthRelayWriteScope]).pipe(
      Effect.flatMap((client) => client.connect.unlink({ headers: {} })),
      Effect.timeout(CLOUD_CLI_LIVE_SERVER_TIMEOUT),
      Effect.scoped,
    ),
  );
  return Exit.isSuccess(result)
    ? ({ status: "succeeded" } satisfies LiveCloudActionResult)
    : ({ status: "failed", cause: result.cause } satisfies LiveCloudActionResult);
});

// One check probes the endpoint, the tunnel edge, and Tailscale, each with its own timeout.
const CLOUD_CLI_REACHABILITY_TIMEOUT = Duration.seconds(30);
const CLOUD_CLI_REACHABILITY_WAIT = Duration.seconds(60);
const CLOUD_CLI_REACHABILITY_RETRY = Duration.seconds(5);

/** Asks the running server to check Neko Connect now. `null` when no server answers. */
const checkLiveReachability = Effect.fn("cloud.cli.check_live_reachability")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) return null;
  return yield* RunningServer.serverClient(runtimeState.value.origin, [AuthRelayReadScope]).pipe(
    Effect.flatMap((client) => client.connect.checkReachability({ headers: {} })),
    Effect.timeout(CLOUD_CLI_REACHABILITY_TIMEOUT),
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );
});

function formatAlertBox(text: string): string {
  const lines = text.split("\n");
  const width = Math.max(...lines.map((line) => line.length));
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  const red = (line: string) => (color ? `\x1b[1;31m${line}\x1b[0m` : line);
  return [
    `┌${"─".repeat(width + 2)}┐`,
    ...lines.map((line) => `│ ${line.padEnd(width)} │`),
    `└${"─".repeat(width + 2)}┘`,
  ]
    .map(red)
    .join("\n");
}

/**
 * Waits for the server that `t3 connect` just started to prove other devices
 * can reach it, so a broken tunnel fails setup instead of looking green.
 */
export const waitForReachability = Effect.fn("cloud.cli.wait_for_reachability")(function* () {
  yield* Console.log("Checking Neko Connect...");
  const deadline =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(CLOUD_CLI_REACHABILITY_WAIT);
  let last: EnvironmentConnectReachability | null = null;
  while (true) {
    last = (yield* checkLiveReachability()) ?? last;
    if (last?.status === "reachable") {
      yield* Console.log("✓ Neko Connect is reachable.");
      return;
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) break;
    yield* Effect.sleep(CLOUD_CLI_REACHABILITY_RETRY);
  }
  yield* Console.error(
    formatAlertBox(
      last === null
        ? "✕ Could not check Neko Connect\n  The T3 server on this machine did not answer.\n  Fix: run `t3 service status`, then `t3 connect status`."
        : formatReachabilityFailure(last),
    ),
  );
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

type RelayUnlinkResult =
  | { readonly status: "not-authenticated" }
  | { readonly status: "revoked" }
  | { readonly status: "not-linked" };

type CloudDisconnectOperation = "live-server-unlink" | "relay-environment-unlink";

const logCloudDisconnectFailure = (
  operation: CloudDisconnectOperation,
  clearAuthorization: boolean,
  cause: Cause.Cause<unknown>,
) =>
  Effect.logWarning("Neko Connect disconnect operation failed.").pipe(
    Effect.annotateLogs({
      operation,
      clearAuthorization,
      cause: Cause.pretty(cause),
    }),
  );

const unlinkRelayEnvironment = Effect.fn("cloud.cli.unlink_relay_environment")(function* () {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const token = yield* tokens.getExisting;
  if (Option.isNone(token)) {
    return { status: "not-authenticated" } satisfies RelayUnlinkResult;
  }

  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  // The relay this environment linked through; a CLI sign-in to another relay cannot revoke it.
  const linkedRelayUrl = yield* (yield* ServerSecretStore.ServerSecretStore).get(RELAY_URL_SECRET);
  const relayUrl = Option.isSome(linkedRelayUrl)
    ? bytesToString(linkedRelayUrl.value)
    : token.value.relayUrl;
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.delete(
    `${relayUrl}/v1/client/environment-links/${encodeURIComponent(environmentId)}`,
  ).pipe(
    HttpClientRequest.bearerToken(token.value.accessToken),
    httpClient.execute,
    Effect.flatMap(filterRelayResponse),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(RelayOkResponse)),
    withRelayClientTracing,
  );
  return response.ok
    ? ({ status: "revoked" } satisfies RelayUnlinkResult)
    : ({ status: "not-linked" } satisfies RelayUnlinkResult);
});

/**
 * Prints the local disconnect outcome, then whether the relay record was revoked.
 * A missing CLI login or a failed relay DELETE leaves that record registered, so
 * those outcomes warn to deregister it from the Neko Connect account page.
 */
const reportCloudDisconnectResults = Effect.fn("cloud.cli.report_disconnect_results")(
  function* (input: {
    readonly clearAuthorization: boolean;
    readonly liveResult: LiveCloudActionResult;
    readonly relayResult: Exit.Exit<RelayUnlinkResult, unknown>;
  }) {
    if (input.liveResult.status === "failed") {
      yield* logCloudDisconnectFailure(
        "live-server-unlink",
        input.clearAuthorization,
        input.liveResult.cause,
      );
      yield* Console.warn(
        "Neko Connect is disabled, but the running server could not stop its tunnel.\nRestart that server to stop the connector.",
      );
    } else {
      yield* Console.log("Neko Connect is disabled locally.");
      // A killed server cannot stop the connector it started, and nothing adopts it on restart.
      if (input.liveResult.status === "server-gone") {
        yield* Console.warn(
          "The server that ran Neko Connect is gone, but its cloudflared process may still be running.\nStop that process if it is.",
        );
      }
    }

    if (Exit.isFailure(input.relayResult)) {
      yield* logCloudDisconnectFailure(
        "relay-environment-unlink",
        input.clearAuthorization,
        input.relayResult.cause,
      );
      yield* Console.warn(
        input.clearAuthorization
          ? "Could not revoke the relay-side environment record before signing out.\nThe stored CLI authorization was still removed locally."
          : "Could not revoke the relay-side environment record yet.\nRun `t3 connect unlink` again when the relay is reachable, or deregister it in the Neko Connect account page of any signed-in client.",
      );
    } else if (input.relayResult.value.status === "not-authenticated") {
      yield* Console.warn(
        "The relay-side environment record was not revoked.\nDeregister it in the Neko Connect account page of any signed-in client, or run `t3 connect login` and retry.",
      );
    } else if (input.relayResult.value.status === "revoked") {
      yield* Console.log("Revoked the relay-side environment record.");
    }
  },
);

export const disconnectCloud = Effect.fn("cloud.cli.disconnect")(function* (options: {
  readonly clearAuthorization: boolean;
}) {
  yield* CliState.setCliDesiredCloudLink(false);
  const liveResult = yield* runLiveCloudUnlink();
  const relayResult = yield* Effect.exit(unlinkRelayEnvironment());
  yield* CliState.clearPersistedCloudLink;

  if (options.clearAuthorization) {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    yield* tokens.clear;
  }

  yield* reportCloudDisconnectResults({
    clearAuthorization: options.clearAuthorization,
    liveResult,
    relayResult,
  });

  if (options.clearAuthorization) {
    yield* Console.log(
      "Signed out of Neko Connect locally.\nThe background service is managed separately with `t3 service`.",
    );
  }
  return liveResult;
});

export const runCloudCommand = Effect.fn("cloud.cli.run_cloud_command")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string> },
  run: Effect.Effect<
    A,
    E,
    | ServerSecretStore.ServerSecretStore
    | CliTokenManager.CloudCliTokenManager
    | RelayClient.RelayClient
    | EnvironmentAuth.EnvironmentAuth
    | BootService.BootService
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
    | Prompt.Environment
    | ServerConfig.ServerConfig
    | ServerEnvironment.ServerEnvironmentIdentity
    | ManagedPolicy.ManagedPolicy
  >,
  options?: {
    readonly quietLogs?: boolean;
  },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  const minimumLogLevel = options?.quietLogs ? "Error" : config.logLevel;
  const layerRuntime = Layer.mergeAll(
    ServerSecretStore.layer,
    CliTokenManager.layer.pipe(
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ExternalLauncher.layer),
    ),
    RelayClient.layerCloudflared({ baseDir: config.baseDir }),
    EnvironmentAuth.layerRuntime,
    CliService.layer(config),
    RelayTracing.layerHeadlessRelayClient.pipe(Layer.provide(ManagedPolicy.layer)),
  ).pipe(
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
  );
  return yield* run.pipe(Effect.provide(layerRuntime));
});

/** Status, unlink, and logout stay available so a machine can leave Connect the policy turned off. */
export const requireConnectAllowed = Effect.gen(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  if (!ManagedLimits.allowsConnect(policy)) {
    return yield* ManagedLimits.refuseConnect(policy);
  }
});

const connectedAs = (identity: string | null): string => (identity ? ` as ${identity}` : "");

function formatRelayClientReady(version: string): string {
  return `✓ Relay client ready · cloudflared ${version}`;
}

const linkEnvironmentForConnect = Effect.fn("cloud.cli.link_environment")(function* (options: {
  readonly login: RelayLoginOptions;
  readonly publishOnly?: boolean;
  /** For `t3 up`, where the user already chose Neko Connect: install it quietly, without asking. */
  readonly installRelayClient?: boolean;
}) {
  const publishOnly = options.publishOnly ?? false;
  const identity = yield* authorizeCli(options.login);
  if (!publishOnly && (yield* relayNeedsCloudflared())) {
    const relayClient = yield* RelayClient.RelayClient;
    const installed = yield* acquireRelayClientForLink(
      relayClient,
      options.installRelayClient === true ? () => Effect.succeed(true) : confirmRelayClientInstall,
      options.installRelayClient === true
        ? (event) =>
            event.type === "progress" && event.stage === "downloading"
              ? Console.log("Installing the Neko Connect relay client...")
              : Effect.void
        : reportRelayClientInstallProgress,
    );
    if (Option.isNone(installed)) {
      yield* Console.log("Neko Connect setup cancelled. The relay client was not installed.");
      return null;
    }
    if (options.installRelayClient !== true) {
      yield* Console.log(formatRelayClientReady(installed.value.version));
    }
  }

  yield* CliState.setCliDesiredCloudLink(true, publishOnly ? "publish_only" : "managed");
  if (yield* CliState.dropRevokedCloudLink) {
    yield* Console.log("Replacing the link Neko Connect revoked.");
  }
  if (publishOnly) {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, stringToBytes("true"));
  }
  return { identity } as const;
});
export { linkEnvironmentForConnect };

const connectLoginCommand = Command.make("login", {
  ...projectLocationFlags,
  ...relayLoginFlags,
}).pipe(
  Command.withDescription(
    "Sign in to your Neko Connect relay without enabling remote access. Asks for anything not passed as a flag or set in T3CODE_RELAY_URL, T3CODE_RELAY_USERNAME and T3CODE_RELAY_PASSWORD.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        yield* requireConnectAllowed;
        yield* Console.log("Neko Connect\n");
        const identity = yield* authorizeCli(flags);
        yield* Console.log(`✓ Signed in${connectedAs(identity)}`);
      }),
    ),
  ),
);

const connectLinkCommand = Command.make("link", {
  ...projectLocationFlags,
  ...relayLoginFlags,
  publishOnly: Flag.Boolean("publish-only").pipe(
    Flag.withDescription(
      "Link to publish agent activity only, with no managed tunnel. Reach this environment out of band (e.g. Tailscale).",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Authorize this environment for Neko Connect on next start."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        yield* requireConnectAllowed;
        yield* Console.log("Neko Connect\n");
        const linked = yield* linkEnvironmentForConnect({
          login: flags,
          publishOnly: flags.publishOnly,
        });
        if (linked) {
          const config = yield* ServerConfig.ServerConfig;
          const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
          const purpose = flags.publishOnly
            ? "publish agent activity (no managed tunnel)"
            : "make this machine reachable";
          const next = Option.isSome(running)
            ? `A nekocode server is already running. Restart it to ${purpose}: run \`${yield* resolveHostCliHint("service restart", flags.baseDir)}\` for the background service, or stop the server and start it again.`
            : flags.publishOnly
              ? `Start T3 to ${purpose}.`
              : `Start the server with \`${yield* resolveHostCliHint("serve", flags.baseDir)}\` to ${purpose}.`;
          yield* Console.log(`✓ Authorized${connectedAs(linked.identity)}\n\nNext\n  ${next}`);
        }
      }),
    ),
  ),
);

const connectStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show Neko Connect setup and check that other devices can reach this machine.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const relayClient = yield* RelayClient.RelayClient;
        const tokens = yield* CliTokenManager.CloudCliTokenManager;
        const [
          cliDesired,
          managedTunnel,
          cliAuthenticated,
          relayCredential,
          cloudUserId,
          relayUrl,
          publishAgentActivity,
          revoked,
          executable,
          linkMode,
        ] = yield* Effect.all(
          [
            CliState.readCliDesiredCloudLink,
            secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
            tokens.hasCredential,
            secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
            secrets.get(CLOUD_LINKED_USER_ID),
            secrets.get(RELAY_URL_SECRET),
            secrets.get(PUBLISH_AGENT_ACTIVITY_SECRET),
            secrets.get(CLOUD_LINK_REVOKED),
            relayClient.resolve,
            CliState.readCliDesiredLinkMode,
          ],
          { concurrency: "unbounded" },
        );
        // A link made in the desktop, web, or mobile app saves the tunnel config but no CLI marker.
        const desired = cliDesired || Option.isSome(managedTunnel);
        // Such a link authorizes the environment with its relay credential, not a CLI sign-in.
        const authenticated = cliAuthenticated || Option.isSome(relayCredential);
        // A publish-only link has no tunnel for other devices to reach.
        const reachability =
          desired && linkMode === "managed" ? yield* checkLiveReachability() : null;
        const status: CloudCliStatus = {
          desired,
          authenticated,
          linked: Option.isSome(cloudUserId),
          revoked: Option.isSome(cloudUserId) && Option.isSome(revoked),
          cloudUserId: Option.isSome(cloudUserId) ? bytesToString(cloudUserId.value) : null,
          relayUrl: Option.isSome(relayUrl) ? bytesToString(relayUrl.value) : null,
          publishAgentActivity: isAgentActivityPublishingEnabledValue(
            Option.isSome(publishAgentActivity) ? bytesToString(publishAgentActivity.value) : null,
          ),
          relayClient: executable,
          linkMode,
          reachability,
        };
        const commands = {
          link: yield* resolveHostCliHint("connect link", flags.baseDir),
          serviceStatus: yield* resolveHostCliHint("service status", flags.baseDir),
        };
        yield* Console.log(formatCloudStatus(status, commands, { json: flags.json }));
      }),
      {
        quietLogs: flags.json,
      },
    ),
  ),
);

const connectPublishCommand = Command.make("publish", {
  ...projectLocationFlags,
  disable: Flag.Boolean("disable").pipe(
    Flag.withDescription("Stop publishing agent activity to your mobile clients."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Toggle publishing agent activity (push notifications and Live Activities) to your mobile clients.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const tokens = yield* CliTokenManager.CloudCliTokenManager;
        const enabled = !flags.disable;
        if (enabled) yield* requireConnectAllowed;
        yield* secrets.set(
          PUBLISH_AGENT_ACTIVITY_SECRET,
          stringToBytes(enabled ? "true" : "false"),
        );
        if (!enabled) {
          // Cancel unprovisioned publish-only links too, or the next start will recreate them.
          // Managed links also serve the tunnel and must survive.
          const linkedNow = Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID));
          if (!linkedNow && (yield* CliState.readCliDesiredLinkMode) === "publish_only") {
            yield* CliState.setCliDesiredCloudLink(false);
            yield* Console.log("Cancelled the pending publish-only Neko Connect link.");
          }
          yield* Console.log("Publishing agent activity disabled.");
          return;
        }

        yield* Console.log("Publishing agent activity enabled.");
        const linked = Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID));
        if (linked) {
          return;
        }

        if (!(yield* tokens.hasCredential)) {
          const loginCommand = yield* resolveHostCliHint("connect login", flags.baseDir);
          yield* Console.log(
            `Run \`${loginCommand}\` first so this environment can be authorized to publish.`,
          );
          return;
        }
        // A desired managed link already covers publishing and must not be downgraded.
        if (yield* CliState.readCliDesiredCloudLink) {
          yield* Console.log(
            "A Neko Connect link is already pending. Start T3 to finish provisioning it; publishing starts once it links.",
          );
          return;
        }
        yield* CliState.setCliDesiredCloudLink(true, "publish_only");
        yield* Console.log(
          "Restart T3 to finish authorizing this environment to publish (no managed tunnel is created).",
        );
      }),
    ),
  ),
);

const connectUnlinkCommand = Command.make("unlink", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription("Disable Neko Connect while retaining the stored authorization."),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ clearAuthorization: false })),
  ),
);

const connectLogoutCommand = Command.make("logout", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription("Disable Neko Connect and clear the stored CLI authorization."),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ clearAuthorization: true })),
  ),
);

// `t3 connect` itself is `t3 up --connect`, in up.ts.
export const connectSubcommands = [
  connectLoginCommand,
  connectLinkCommand,
  connectPublishCommand,
  connectStatusCommand,
  connectUnlinkCommand,
  connectLogoutCommand,
] as const;
