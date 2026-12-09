# Neko Connect

Neko Connect is a self-hosted relay ([`infra/relay`](../../infra/relay/README.md)) that owns its
own accounts. There is no third-party identity provider and no hosted default: every client and the
CLI ask the user for the relay's address when they sign in, and keep it with the session.

The relay manages accounts, environment links, bootstrap credentials, and tunnel allocations.
Regular HTTP and WebSocket traffic goes directly from clients to the environment's tunnel
hostname; the relay is not in the data path.

The one forwarded exception is automation webhooks
([`HookForwarder.ts`](../../infra/relay/src/hooks/HookForwarder.ts)), which give senders a stable
URL while leaving token/signature verification to the environment and keeping bodies/tokens out of
traces. Opt-in offline holding stores raw webhook requests per link
([`HookInboxStore.ts`](../../infra/relay/src/hooks/HookInboxStore.ts)) with per-link ordering,
retry timing, and size caps, because the relay cannot check which requests are genuine.

## Accounts

- **The relay is the identity provider.** Usernames and password hashes live in the relay's
  Postgres ([`Accounts.ts`](../../infra/relay/src/accounts/Accounts.ts)). A sign-in returns a
  short-lived access token and a rotating refresh token; clients send the access token wherever
  they used to send a third-party session JWT, so the DPoP bootstrap below is unchanged.
- **One relay per session.** A stored session carries its relay URL. Switching relays is a sign-out
  followed by a sign-in, so tokens are never sent to a relay that did not issue them.
- **Registration is the operator's choice.** `open`, `invite` (the default), or `closed`. The first
  account becomes an administrator, and the relay refuses to remove or demote the last active one.
- **Disabling or deleting an account revokes its sessions at once.** Deleting also revokes its
  environment links, so no environment can mint credentials for it again.

## The relay is a trusted broker

- **DPoP-bound bootstrap minting.** For a linked user, the relay asks the environment to mint a
  one-time bootstrap credential bound to the client's DPoP key. The client redeems it directly with
  the environment for an [environment session](./04_environment-auth.md). The relay never sees session
  tokens, and a bootstrap credential is useless without the client's proof key.
- **Mutual authentication.** The environment accepts only bounded, replay-guarded relay proofs for
  its own identity, linked user, and operation; the relay verifies signed environment responses
  bound to the request nonce and client proof key so nothing behind the tunnel can impersonate the
  environment ([`CloudLink.ts`](../../apps/server/src/cloud/CloudLink.ts),
  [`EnvironmentConnector.ts`](../../infra/relay/src/environments/EnvironmentConnector.ts)).
- **Explicit trust assumption & device approval.** DPoP protects an honest exchange, not a
  compromised relay signing key. Enabling `requireConnectDeviceApproval` shifts trust from the relay
  to approved DPoP key thumbprints: untrusted keys mint credentials that cannot be spent until
  someone with `access:write` approves the key, and revoking a key revokes all of its sessions and
  pending credentials. Approving admits a device already signed in to the owner's relay account
  and returns no credential to the approver, so `access:write` alone is enough, as it is for
  turning the setting off.
- **Key agreement is delegated; signatures are classical.** Connect has no key exchange of its
  own. Confidentiality is the TLS of each network hop: by default the connector starts cloudflared
  in its post-quantum mode, which refuses a classical handshake with the edge
  ([`ManagedEndpointRuntime.ts`](../../apps/server/src/cloud/ManagedEndpointRuntime.ts)), and
  clients and the server's outbound requests use their platform's TLS. Clients sign DPoP proofs
  with ES256; relay and environment JWTs are Ed25519
  ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)), so replacing either moves every party
  that verifies it.
- **Anti-hijack and anti-SSRF rules.** Managed tunnels expose only the server's own loopback HTTP
  origin (ignoring caller-supplied origins). The relay refuses to relink an active environment ID
  under a different key until unlinked, resolves endpoints only from its own managed allocations,
  and never follows redirects on health or mint requests.

## Tunnels

- Cloudflare named tunnels in the **operator's own** Cloudflare account are the primary path. The
  relay holds the API token and creates one tunnel and DNS record per environment.
- A WebSocket tunnel through the relay is the fallback for relays without Cloudflare. It puts the
  relay in the data path, so it is only used when no Cloudflare tunnel can be allocated.

## Link, allocation, and tunnel lifetimes

- CLI sign-in, desired exposure, and a running connector have separate lifetimes: linking can
  record intent while stopped, and signing out revokes relay credentials without uninstalling the
  background service.
- Normal CLI shutdown releases its tunnel while keeping the hostname reservation and allocation
  record (so the environment shows offline rather than unauthorized). Client-installed links and
  update handoffs retain the tunnel across shutdown so updates do not pay DNS/routing propagation
  delay.
- Every allocation mutation bumps its `generation`. Unlink commits authorization revocation before
  external teardown, and release/reclamation lock on the claimed generation so delayed cleanup never
  deletes a tunnel reused by a concurrent restart or relink
  ([`ManagedEndpointProvider.ts`](../../infra/relay/src/environments/ManagedEndpointProvider.ts)).
- Idle tunnel reclamation deletes only tunnels whose host has registered recovery (and never
  unallocated orphans) so hosts that cannot self-heal are left alone.
