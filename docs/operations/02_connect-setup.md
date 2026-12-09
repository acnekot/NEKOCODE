# Neko Connect setup

Deploying a relay and pointing builds at it. See [Neko Connect](../internals/06_t3-connect.md) for trust boundaries and [infra/relay/README.md](../../infra/relay/README.md) for the Docker deployment and every relay variable.

## Clients need no build-time configuration

Fresh clones and release builds already include Neko Connect. Web, desktop, and mobile ask for the relay's `https://` address on the sign-in screen; the CLI asks in `t3 connect` (or reads `--relay` / `T3CODE_RELAY_URL`). Never bake a relay URL, account, or token into a build.

## First run

1. Deploy the relay with `docker compose up -d` from `infra/relay` and point `RELAY_DOMAIN` at it.
2. Sign in from any client with the relay address. The first account registered becomes an administrator.
3. Registration defaults to `invite`. Administrators create invite codes, switch the mode to `open` or `closed`, and disable or delete accounts from the Administration page of the account dialog (web/desktop) or of the account screen (mobile).

## Android FCM push setup

The relay sends Android push notifications directly via FCM HTTP v1 (no Expo Push account required):

1. Register each Android package (`dev.acnekot.nekocode.{dev,preview}` / `dev.acnekot.nekocode`) in Firebase and download `google-services.json`.
2. Pass `T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/abs/path/google-services.json` when prebuilding/building locally or as an EAS file variable.
3. Enable the FCM API and store the Firebase service-account JSON only in the relay's `FCM_SERVICE_ACCOUNT` secret (never in EAS app env or the repo).
