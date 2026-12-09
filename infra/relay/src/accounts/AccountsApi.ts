import { type RelayAccountError, RelayApi, RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import { relayInternalErrorResponse } from "../http/Api.ts";
import * as Accounts from "./Accounts.ts";

const internal = () => relayInternalErrorResponse("database_unavailable");

/** Account errors pass through; a persistence failure becomes the relay's internal error. */
const handled = <A, R>(
  effect: Effect.Effect<A, Accounts.AccountPersistenceError | RelayAccountError, R>,
) => effect.pipe(Effect.catchTags({ AccountPersistenceError: internal }));

const relayInfo = Effect.gen(function* () {
  const accounts = yield* Accounts.Accounts;
  const config = yield* RelayConfiguration.RelayConfiguration;
  return {
    registrationMode: yield* accounts.registrationMode,
    initialized: yield* accounts.isInitialized,
    cloudflareTunnels:
      config.managedEndpointBaseDomain !== undefined && !config.fallbackTunnelEnabled,
    fallbackTunnel: config.fallbackTunnelEnabled,
  };
});

export const layerAccountsApi = HttpApiBuilder.group(
  RelayApi,
  "accounts",
  Effect.fnUntraced(function* (handlers) {
    const accounts = yield* Accounts.Accounts;
    const config = yield* RelayConfiguration.RelayConfiguration;
    const info = relayInfo.pipe(
      Effect.provideService(Accounts.Accounts, accounts),
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
    );
    return handlers
      .handle(
        "info",
        Effect.fn("relay.api.accounts.info")(function* () {
          return yield* info.pipe(Effect.catchTags({ AccountPersistenceError: internal }));
        }),
      )
      .handle(
        "register",
        Effect.fn("relay.api.accounts.register")(function* ({ payload }) {
          return yield* handled(accounts.register(payload));
        }),
      )
      .handle(
        "login",
        Effect.fn("relay.api.accounts.login")(function* ({ payload }) {
          return yield* handled(accounts.login(payload));
        }),
      )
      .handle(
        "refresh",
        Effect.fn("relay.api.accounts.refresh")(function* ({ payload }) {
          return yield* handled(accounts.refresh(payload.refreshToken));
        }),
      )
      .handle(
        "logout",
        Effect.fn("relay.api.accounts.logout")(function* ({ payload }) {
          yield* accounts
            .logout(payload.refreshToken)
            .pipe(Effect.catchTags({ AccountPersistenceError: internal }));
          return { ok: true as const };
        }),
      );
  }),
);

export const layerAccountMeApi = HttpApiBuilder.group(
  RelayApi,
  "accountMe",
  Effect.fnUntraced(function* (handlers) {
    const accounts = yield* Accounts.Accounts;
    return handlers
      .handle(
        "me",
        Effect.fn("relay.api.accountMe.me")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          return yield* handled(accounts.getUser(userId));
        }),
      )
      .handle(
        "changePassword",
        Effect.fn("relay.api.accountMe.changePassword")(function* ({ payload }) {
          const { userId } = yield* RelayClientPrincipal;
          yield* handled(accounts.changePassword({ userId, ...payload }));
          return { ok: true as const };
        }),
      );
  }),
);

export const layerAccountAdminApi = HttpApiBuilder.group(
  RelayApi,
  "accountAdmin",
  Effect.fnUntraced(function* (handlers) {
    const accounts = yield* Accounts.Accounts;
    const config = yield* RelayConfiguration.RelayConfiguration;
    const requireAdmin = RelayClientPrincipal.pipe(
      Effect.flatMap(({ userId }) =>
        handled(accounts.requireAdmin(userId).pipe(Effect.as(userId))),
      ),
    );
    return handlers
      .handle(
        "listUsers",
        Effect.fn("relay.api.accountAdmin.listUsers")(function* () {
          yield* requireAdmin;
          return { users: yield* handled(accounts.listUsers) };
        }),
      )
      .handle(
        "updateUser",
        Effect.fn("relay.api.accountAdmin.updateUser")(function* ({ params, payload }) {
          yield* requireAdmin;
          return yield* handled(accounts.updateUser({ userId: params.userId, ...payload }));
        }),
      )
      .handle(
        "deleteUser",
        Effect.fn("relay.api.accountAdmin.deleteUser")(function* ({ params }) {
          yield* requireAdmin;
          yield* handled(accounts.deleteUser(params.userId));
          return { ok: true as const };
        }),
      )
      .handle(
        "listInvites",
        Effect.fn("relay.api.accountAdmin.listInvites")(function* () {
          yield* requireAdmin;
          return { invites: yield* handled(accounts.listInvites) };
        }),
      )
      .handle(
        "createInvite",
        Effect.fn("relay.api.accountAdmin.createInvite")(function* ({ payload }) {
          const createdBy = yield* requireAdmin;
          return yield* handled(accounts.createInvite({ createdBy, ...payload }));
        }),
      )
      .handle(
        "deleteInvite",
        Effect.fn("relay.api.accountAdmin.deleteInvite")(function* ({ params }) {
          yield* requireAdmin;
          yield* handled(accounts.deleteInvite(params.inviteId));
          return { ok: true as const };
        }),
      )
      .handle(
        "setRegistrationMode",
        Effect.fn("relay.api.accountAdmin.setRegistrationMode")(function* ({ payload }) {
          yield* requireAdmin;
          yield* handled(accounts.setRegistrationMode(payload.mode));
          return yield* relayInfo.pipe(
            Effect.provideService(Accounts.Accounts, accounts),
            Effect.provideService(RelayConfiguration.RelayConfiguration, config),
            Effect.catchTags({ AccountPersistenceError: internal }),
          );
        }),
      );
  }),
);
