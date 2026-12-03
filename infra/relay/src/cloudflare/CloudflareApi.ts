import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const TUNNEL_CONFIGURATION_NOT_FOUND = 1055;

export class CloudflareApiError extends Schema.TaggedError<CloudflareApiError>()(
  "CloudflareApiError",
  {
    method: Schema.String,
    path: Schema.String,
    status: Schema.Number,
    codes: Schema.Array(Schema.Number),
    detail: Schema.String,
    retryAfterSeconds: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cloudflare ${this.method} ${this.path} failed (${this.status}): ${this.detail}`;
  }

  /** Read by the managed endpoint rate-limit gate to size its pause. */
  get retryAfter(): Duration.Duration | undefined {
    return this.retryAfterSeconds === undefined
      ? undefined
      : Duration.seconds(this.retryAfterSeconds);
  }
}

export interface CloudflareTunnel {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly status?: string | null;
  readonly createdAt?: string | null;
  readonly connsInactiveAt?: string | null;
  readonly deletedAt?: string | null;
}

export interface CloudflareApiSettings {
  readonly apiToken: Redacted.Redacted<string>;
  readonly accountId: string;
  readonly zoneId: string;
}

interface Envelope {
  readonly success?: boolean;
  readonly result?: unknown;
  readonly result_info?: {
    readonly page?: number;
    readonly per_page?: number;
    readonly total_count?: number;
  };
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
}

const toTunnel = (value: unknown): CloudflareTunnel => {
  const row = (value ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : null);
  return {
    id: text("id"),
    name: text("name"),
    status: text("status"),
    createdAt: text("created_at"),
    connsInactiveAt: text("conns_inactive_at"),
    deletedAt: text("deleted_at"),
  };
};

/**
 * A small REST client for the Cloudflare calls the managed tunnel provider needs.
 * Without settings every call fails, which the provider reports as tunnels being unavailable.
 */
export const make = Effect.fnUntraced(function* (settings: CloudflareApiSettings | undefined) {
  const client = yield* HttpClient.HttpClient;
  const request = Effect.fn("CloudflareApi.request")(function* (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    yield* Effect.annotateCurrentSpan({ "cloudflare.method": method, "cloudflare.path": path });
    if (settings === undefined) {
      return yield* new CloudflareApiError({
        method,
        path,
        status: 0,
        codes: [],
        detail: "Cloudflare is not configured on this relay",
      });
    }
    const base = HttpClientRequest.make(method)(`${CLOUDFLARE_API_BASE}${path}`).pipe(
      HttpClientRequest.bearerToken(Redacted.value(settings.apiToken)),
    );
    const response = yield* client
      .execute(body === undefined ? base : base.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.mapError(
          (cause) =>
            new CloudflareApiError({
              method,
              path,
              status: 0,
              codes: [],
              detail: "network",
              cause,
            }),
        ),
      );
    const envelope = (yield* response.json.pipe(
      Effect.mapError(
        () =>
          new CloudflareApiError({
            method,
            path,
            status: response.status,
            codes: [],
            detail: "invalid response body",
          }),
      ),
    )) as Envelope;
    if (response.status >= 400 || envelope.success === false) {
      const retryAfter = Number(response.headers["retry-after"]);
      return yield* new CloudflareApiError({
        method,
        path,
        status: response.status,
        codes: (envelope.errors ?? []).flatMap((error) =>
          typeof error.code === "number" ? [error.code] : [],
        ),
        detail:
          (envelope.errors ?? [])
            .map((error) => error.message)
            .filter(Boolean)
            .join("; ") || `HTTP ${response.status}`,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      });
    }
    return envelope;
  });

  const account = `/accounts/${encodeURIComponent(settings?.accountId ?? "-")}/cfd_tunnel`;
  const zone = `/zones/${encodeURIComponent(settings?.zoneId ?? "-")}/dns_records`;
  const tunnelPath = (tunnelId: string) => `${account}/${encodeURIComponent(tunnelId)}`;

  return {
    getTunnel: (tunnelId: string) =>
      request("GET", tunnelPath(tunnelId)).pipe(
        Effect.map((envelope) => toTunnel(envelope.result)),
      ),
    listTunnels: Effect.fnUntraced(function* (input: {
      readonly isDeleted: false;
      readonly name?: string;
      readonly includePrefix?: string;
      readonly status?: "inactive" | "down";
      readonly existedAt?: string;
      readonly wasInactiveAt?: string;
      readonly page?: number;
      readonly perPage?: number;
    }) {
      const query = new URLSearchParams({ is_deleted: "false" });
      if (input.name !== undefined) query.set("name", input.name);
      if (input.includePrefix !== undefined) query.set("include_prefix", input.includePrefix);
      if (input.status !== undefined) query.set("status", input.status);
      if (input.existedAt !== undefined) query.set("existed_at", input.existedAt);
      if (input.wasInactiveAt !== undefined) query.set("was_inactive_at", input.wasInactiveAt);
      if (input.page !== undefined) query.set("page", String(input.page));
      if (input.perPage !== undefined) query.set("per_page", String(input.perPage));
      return yield* request("GET", `${account}?${query.toString()}`).pipe(
        Effect.map((envelope) => ({
          result: Array.isArray(envelope.result) ? envelope.result.map(toTunnel) : [],
          resultInfo: {
            page: envelope.result_info?.page ?? null,
            perPage: envelope.result_info?.per_page ?? null,
            totalCount: envelope.result_info?.total_count ?? null,
          },
        })),
      );
    }),
    createTunnel: (input: { readonly name: string; readonly configSrc: "cloudflare" }) =>
      request("POST", account, { name: input.name, config_src: input.configSrc }).pipe(
        Effect.map((envelope) => toTunnel(envelope.result)),
      ),
    putTunnelConfiguration: (
      tunnelId: string,
      config: {
        readonly ingress: ReadonlyArray<{ readonly hostname?: string; readonly service: string }>;
      },
    ) => request("PUT", `${tunnelPath(tunnelId)}/configurations`, { config }),
    getTunnelConfiguration: (tunnelId: string) =>
      request("GET", `${tunnelPath(tunnelId)}/configurations`).pipe(
        Effect.map((envelope) => {
          const config = (envelope.result as { config?: { ingress?: unknown } } | null)?.config;
          const ingress = Array.isArray(config?.ingress) ? config.ingress : [];
          return {
            ingress: ingress as ReadonlyArray<{
              readonly hostname?: string | null;
              readonly path?: string | null;
              readonly service: string;
            }>,
          };
        }),
        Effect.catchIf(
          (error) => error.codes.includes(TUNNEL_CONFIGURATION_NOT_FOUND),
          () => Effect.succeed({ ingress: [] }),
        ),
      ),
    getTunnelToken: (tunnelId: string) =>
      request("GET", `${tunnelPath(tunnelId)}/token`).pipe(
        Effect.map((envelope) => String(envelope.result ?? "")),
      ),
    deleteTunnel: (tunnelId: string) => request("DELETE", tunnelPath(tunnelId)),
    /** Rotates the secret so connectors cannot reconnect, then drops the ones still attached. */
    disconnectTunnel: (tunnelId: string, tunnelSecret: string) =>
      request("PATCH", tunnelPath(tunnelId), { tunnel_secret: tunnelSecret }).pipe(
        Effect.andThen(request("DELETE", `${tunnelPath(tunnelId)}/connections`)),
        Effect.asVoid,
      ),
    listDnsRecords: (hostname: string) =>
      request("GET", `${zone}?${new URLSearchParams({ name: hostname }).toString()}`).pipe(
        Effect.map((envelope) =>
          (Array.isArray(envelope.result) ? envelope.result : []).flatMap((record) => {
            const row = record as { id?: unknown; name?: unknown };
            return typeof row.id === "string" && typeof row.name === "string"
              ? [{ id: row.id, name: row.name }]
              : [];
          }),
        ),
      ),
    createDnsRecord: (record: unknown) =>
      request("POST", zone, record).pipe(
        Effect.map((envelope) => ({ id: String((envelope.result as { id?: unknown }).id) })),
      ),
    updateDnsRecord: (dnsRecordId: string, record: unknown) =>
      request("PUT", `${zone}/${encodeURIComponent(dnsRecordId)}`, record),
    deleteDnsRecord: (dnsRecordId: string) =>
      request("DELETE", `${zone}/${encodeURIComponent(dnsRecordId)}`),
  };
});

export type CloudflareApi = Effect.Success<ReturnType<typeof make>>;
