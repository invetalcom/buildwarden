import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  REMOTE_STEP_DELTA_STREAM_ENCODING,
  REMOTE_STREAM_ENCODING_PARAM,
  StreamedStepEventEncoder,
  CHAT_ATTACHMENT_LIMITS,
  DEFAULT_REMOTE_ACCESS_PORT,
  REMOTE_ACCESS_HEALTH_PATH,
  REMOTE_ACCESS_INFO_PATH,
  REMOTE_ACCESS_LEGACY_HEALTH_PATH,
  REMOTE_ACCESS_LOOPBACK_HOST,
  REMOTE_ACCESS_MIN_PROTOCOL_VERSION,
  REMOTE_ACCESS_PAIRING_PATH,
  REMOTE_ACCESS_PROTOCOL_VERSION,
  REMOTE_ACCESS_RPC_PATH,
  REMOTE_ACCESS_MCP_PATH,
  REMOTE_ACCESS_SERVER_CAPABILITIES,
  REMOTE_ACCESS_SESSION_COOKIE,
  REMOTE_ACCESS_SESSION_PATH,
  REMOTE_ACCESS_SCOPES,
  REMOTE_ACCESS_WEBSOCKET_PATH,
  type RemoteAccessAuditRecord,
  type RemoteAccessHealth,
  type RemoteAccessInfo,
  type RemoteAccessPairingGrant,
  type RemoteAccessPairingGrantRecord,
  type RemoteAccessPairingInput,
  type RemoteAccessScope,
  type RemoteAccessSession,
  type RemoteAccessSessionRecord,
  type RemoteAccessServerCapability,
  type RemoteCommandIdempotencyRecord,
  type RemoteApiMethod,
  type RemoteApiMethodArgs,
  type RemoteApiMethodResult,
  type RemoteRpcErrorCode,
  type RemoteRpcRequest,
  type RemoteRpcResponse,
  type RemoteStreamEvent,
  type RemoteStreamEventPayloadMap,
  type RemoteStreamEventType,
  type RemoteWebSocketClientMessage,
  type RemoteWebSocketServerMessage,
  type RunBrowserInput,
  VISUAL_REPLY_CONTENT_SECURITY_POLICY,
  VISUAL_REPLY_FRAME_PATH,
} from "@buildwarden/shared";

const MAX_REQUEST_BODY_BYTES = 1_048_576;
// Attachment payloads are base64 inside JSON. Keep ordinary endpoints at 1 MB while allowing an
// authenticated RPC request to carry the shared 20 MB attachment budget plus encoding overhead.
const MAX_RPC_REQUEST_BODY_BYTES = Math.ceil(CHAT_ATTACHMENT_LIMITS.maxTotalBytes / 3) * 4 + MAX_REQUEST_BODY_BYTES;
const MAX_WEBSOCKET_MESSAGE_BYTES = 65_536;
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_REMOTE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const COMMAND_REPLAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REMOTE_RECORD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// Every RPC request and inbound WebSocket message authenticates. Record a session's use
// once per interval (and on a new address) instead of once per request.
const SESSION_AUTHENTICATED_AUDIT_INTERVAL_MS = 15 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;
// Unauthenticated callers must not be able to write one audit row per request.
const FAILED_AUTHENTICATION_AUDIT_INTERVAL_MS = 60 * 1000;
const MAX_TRACKED_AUDIT_KEYS = 1_000;
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIRING_RATE_LIMIT_WINDOW_MS = 60_000;
const PAIRING_RATE_LIMIT_ATTEMPTS = 5;
const DEFAULT_WEBSOCKET_AUTHENTICATION_TIMEOUT_MS = 15_000;
/**
 * Event sockets are pinged this often, and one that has not answered the previous ping is closed.
 * Phones drop connections without closing them, and idle proxies drop quiet ones.
 */
const DEFAULT_WEBSOCKET_HEARTBEAT_MS = 25_000;
const REMOTE_STREAM_EVENTS = [
  "run-organization",
  "run",
  "chat",
  "warning",
  "loop",
  "task",
  "automation",
  "orchestration",
  "terminal-data",
  "terminal-exit",
  "browser",
  "forge",
  "provider-cli-updates",
  "owned-processes",
] as const satisfies readonly RemoteStreamEventType[];
const REMOTE_STREAM_EVENT_SET = new Set<string>(REMOTE_STREAM_EVENTS);
/** Provider CLI status includes host paths and offers installer actions, so it needs the admin scope. */
const isAdminStreamEvent = (event: RemoteStreamEventType): boolean => event === "provider-cli-updates";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const MAX_BROWSER_RUN_FILTERS = 8;
const MAX_WEBSOCKET_BACKPRESSURE_BYTES = 1_048_576;
const MIN_COMPRESSIBLE_WEBSOCKET_BYTES = 512;
const MIN_COMPRESSIBLE_RESPONSE_BYTES = 1_024;
const MAX_REMOTE_LIVE_TOOL_CONTENT_BYTES = 2_048;
const MAX_REMOTE_LIVE_METADATA_STRING_BYTES = 8_192;
const MAX_STATIC_COMPRESSION_CACHE_BYTES = 64 * 1_024 * 1_024;
const gzipAsync = promisify(gzip);
const brotliCompressAsync = promisify(brotliCompress);

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const COMPRESSIBLE_STATIC_EXTENSIONS = new Set([".css", ".html", ".js", ".json", ".svg", ".webmanifest"]);
const isAssetHashCharacter = (character: string): boolean =>
  /[A-Za-z0-9_-]/.test(character);

const isHashedStaticAsset = (relativePath: string): boolean => {
  if (!relativePath.startsWith("assets/")) return false;
  const fileName = relativePath.slice("assets/".length);
  if (!fileName || fileName.includes("/")) return false;
  const extensionStart = fileName.lastIndexOf(".");
  const hashStart = fileName.lastIndexOf("-", extensionStart);
  if (extensionStart < 0 || hashStart < 0 || extensionStart - hashStart <= 6) return false;
  return [...fileName.slice(hashStart + 1, extensionStart)].every(isAssetHashCharacter);
};

type RemoteOperationHandler<Method extends RemoteApiMethod> = (
  ...args: RemoteApiMethodArgs<Method>
) => Promise<RemoteApiMethodResult<Method>>;

type RemoteOperationArgsValidator<Method extends RemoteApiMethod> = (
  args: unknown[],
) => args is RemoteApiMethodArgs<Method>;

export const defineRemoteArgsValidator = <Method extends RemoteApiMethod>(
  predicate: (args: unknown[]) => boolean,
): RemoteOperationArgsValidator<Method> =>
  (args): args is RemoteApiMethodArgs<Method> => predicate(args);

type UntypedRemoteOperationHandler = (...args: unknown[]) => Promise<unknown>;
type UntypedRemoteOperationArgsValidator = (args: unknown[]) => boolean;

interface RegisteredRemoteOperation {
  handler: UntypedRemoteOperationHandler;
  validateArgs: UntypedRemoteOperationArgsValidator;
  requiredScopes: readonly RemoteAccessScope[];
  mutating: boolean;
}

export const validateNoRemoteArgs = (args: unknown[]): args is [] => args.length === 0;

export interface RemoteAuthStore {
  createRemoteAccessPairingGrant(record: RemoteAccessPairingGrantRecord): void;
  consumeRemoteAccessPairingGrant(
    tokenHash: string,
    consumedAt: string,
    clientOrigin: string | null,
  ): RemoteAccessPairingGrantRecord | null;
  createRemoteAccessSession(record: RemoteAccessSessionRecord): void;
  getRemoteAccessSessionByTokenHash(tokenHash: string): RemoteAccessSessionRecord | null;
  listRemoteAccessSessions(): RemoteAccessSession[];
  touchRemoteAccessSession(sessionId: string, lastUsedAt: string): void;
  revokeRemoteAccessSession(sessionId: string, revokedAt: string): boolean;
  addRemoteAccessAuditRecord(record: RemoteAccessAuditRecord): void;
  pruneRemoteAccessRecords(cutoffs: {
    expiredPairingGrantBefore: string;
    securityAuditBefore: string;
    commandReplayBefore: string;
    sessionExpiredAt: string;
  }): number;
}

export interface RemoteAuthServiceOptions {
  store: RemoteAuthStore;
  credentialKey: Uint8Array;
  now?: () => Date;
  pairingTtlMs?: number;
  sessionTtlMs?: number;
  cleanupIntervalMs?: number;
  recordRetentionMs?: number;
}

export interface RemoteAccessAuthenticatedSession {
  session: RemoteAccessSession;
  token: string;
}

const publicSession = ({ tokenHash: _tokenHash, ...session }: RemoteAccessSessionRecord): RemoteAccessSession => session;

const normalizePairingCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

const createPairingCode = (): string => {
  const bytes = randomBytes(12);
  let raw = "";
  for (const byte of bytes) {
    raw += PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length];
  }
  return `BW-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
};

const sanitizeLabel = (label: string | undefined): string => {
  const trimmed = label?.trim().replace(/[\u0000-\u001f\u007f]/g, "") ?? "";
  return trimmed.slice(0, 80) || "Remote browser";
};

const sanitizeScopes = (scopes: RemoteAccessScope[] | undefined): RemoteAccessScope[] => {
  const requested = scopes?.length ? scopes : ["state:read" as const];
  const supported = new Set<RemoteAccessScope>(REMOTE_ACCESS_SCOPES);
  const sanitized = Array.from(new Set(requested.filter((scope) => supported.has(scope))));
  return sanitized.length ? sanitized : ["state:read"];
};

export class RemoteAuthService {
  private readonly now: () => Date;
  private readonly pairingTtlMs: number;
  private readonly sessionTtlMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly recordRetentionMs: number;
  private lastCleanupAt = Number.NEGATIVE_INFINITY;
  private cookieName: string | null = null;
  private readonly lastSessionAudit = new Map<string, { atMs: number; remoteAddress: string | null }>();
  private readonly lastSessionTouchMs = new Map<string, number>();
  private readonly failedAuthenticationAudits = new Map<string, { atMs: number; suppressed: number }>();
  /** Bounded in-memory cache of active sessions, evicted immediately on revocation. */
  private readonly sessionCache = new Map<string, RemoteAccessSessionRecord>();

  constructor(private readonly options: RemoteAuthServiceOptions) {
    if (options.credentialKey.byteLength < 32) {
      throw new Error("Remote authentication credential key must contain at least 32 bytes.");
    }
    this.now = options.now ?? (() => new Date());
    this.pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? DEFAULT_REMOTE_CLEANUP_INTERVAL_MS;
    this.recordRetentionMs = options.recordRetentionMs ?? DEFAULT_REMOTE_RECORD_RETENTION_MS;
    this.maybePrune(this.now());
  }

  createPairingGrant(input: RemoteAccessPairingInput = {}): RemoteAccessPairingGrant {
    const createdAt = this.now();
    this.maybePrune(createdAt);
    const code = createPairingCode();
    const grant: RemoteAccessPairingGrant = {
      id: randomUUID(),
      code,
      scopes: sanitizeScopes(input.scopes),
      createdAt: createdAt.toISOString(),
      clientOrigin: input.clientOrigin ?? null,
      expiresAt: new Date(createdAt.getTime() + this.pairingTtlMs).toISOString(),
    };
    this.options.store.createRemoteAccessPairingGrant({
      id: grant.id,
      scopes: grant.scopes,
      expiresAt: grant.expiresAt,
      createdAt: grant.createdAt,
      tokenHash: this.hashCredential("pairing", normalizePairingCode(code)),
      usedAt: null,
      clientOrigin: grant.clientOrigin ?? null,
    });
    this.audit("pairing-created", "success", { pairingGrantId: grant.id, details: { scopes: grant.scopes } });
    return grant;
  }

  exchangePairingCode(
    code: string,
    label: string | undefined,
    remoteAddress: string | null,
    clientOrigin: string | null = null,
    /** `audience: "mcp"` issues an agent token, which reaches only the MCP endpoint. */
    options: { audience?: "mcp" } = {},
  ): RemoteAccessAuthenticatedSession | null {
    const normalizedCode = normalizePairingCode(code);
    const consumedAt = this.now();
    this.maybePrune(consumedAt);
    const grant = normalizedCode
      ? this.options.store.consumeRemoteAccessPairingGrant(
          this.hashCredential("pairing", normalizedCode),
          consumedAt.toISOString(),
          clientOrigin,
        )
      : null;
    if (!grant) {
      this.audit("pairing-failed", "failure", { remoteAddress });
      return null;
    }

    const token = randomBytes(32).toString("base64url");
    const sessionRecord: RemoteAccessSessionRecord = {
      id: randomUUID(),
      tokenHash: this.hashCredential("session", token),
      label: sanitizeLabel(label),
      scopes: grant.scopes,
      createdAt: consumedAt.toISOString(),
      expiresAt: new Date(consumedAt.getTime() + this.sessionTtlMs).toISOString(),
      lastUsedAt: consumedAt.toISOString(),
      revokedAt: null,
      clientOrigin: grant.clientOrigin ?? null,
      ...(options.audience ? { audience: options.audience } : {}),
    };
    this.options.store.createRemoteAccessSession(sessionRecord);
    this.cacheSession(token, sessionRecord);
    this.audit("pairing-consumed", "success", {
      sessionId: sessionRecord.id,
      pairingGrantId: grant.id,
      remoteAddress,
    });
    return { session: publicSession(sessionRecord), token };
  }

  authenticate(
    token: string | null,
    remoteAddress: string | null,
    options: { audit?: boolean; touch?: boolean; clientOrigin?: string | null } = {},
  ): RemoteAccessSession | null {
    if (!token) {
      return null;
    }
    let session = this.sessionCache.get(token) ?? null;
    if (!session) {
      session = this.options.store.getRemoteAccessSessionByTokenHash(this.hashCredential("session", token));
      if (session && !session.revokedAt) {
        this.cacheSession(token, session);
      }
    }
    const authenticatedAt = this.now();
    this.maybePrune(authenticatedAt);
    if (!session || session.revokedAt || session.expiresAt <= authenticatedAt.toISOString() ||
        (options.clientOrigin !== undefined && session.clientOrigin !== options.clientOrigin)) {
      if (session && (session.revokedAt || session.expiresAt <= authenticatedAt.toISOString())) {
        this.sessionCache.delete(token);
      }
      if (options.audit !== false) {
        this.auditFailedAuthentication(remoteAddress, authenticatedAt.getTime());
      }
      return null;
    }
    const nowMs = authenticatedAt.getTime();
    if (options.touch !== false && this.isDue(this.lastSessionTouchMs.get(session.id), nowMs, SESSION_TOUCH_INTERVAL_MS)) {
      this.options.store.touchRemoteAccessSession(session.id, authenticatedAt.toISOString());
      this.track(this.lastSessionTouchMs, session.id, nowMs);
    }
    if (options.audit !== false) {
      const previous = this.lastSessionAudit.get(session.id);
      if (previous?.remoteAddress !== remoteAddress ||
          this.isDue(previous.atMs, nowMs, SESSION_AUTHENTICATED_AUDIT_INTERVAL_MS)) {
        this.audit("session-authenticated", "success", { sessionId: session.id, remoteAddress });
        this.track(this.lastSessionAudit, session.id, { atMs: nowMs, remoteAddress });
      }
    }
    return { ...publicSession(session), lastUsedAt: authenticatedAt.toISOString() };
  }

  /**
   * Records the first failure per address and interval. The next recorded failure carries
   * how many were left out, so the audit still shows a burst.
   */
  private auditFailedAuthentication(remoteAddress: string | null, nowMs: number): void {
    const key = remoteAddress ?? "";
    const previous = this.failedAuthenticationAudits.get(key);
    if (previous && !this.isDue(previous.atMs, nowMs, FAILED_AUTHENTICATION_AUDIT_INTERVAL_MS)) {
      previous.suppressed += 1;
      return;
    }
    this.audit("session-authentication-failed", "failure", {
      remoteAddress,
      ...(previous?.suppressed ? { details: { omittedFailuresSincePreviousRecord: previous.suppressed } } : {}),
    });
    this.track(this.failedAuthenticationAudits, key, { atMs: nowMs, suppressed: 0 });
  }

  private isDue(previousMs: number | undefined, nowMs: number, intervalMs: number): boolean {
    // A clock moved backwards also counts as due, so records never stop.
    return previousMs === undefined || nowMs - previousMs >= intervalMs || nowMs < previousMs;
  }

  /** Re-inserts the key as newest and evicts the oldest entries beyond the cap. */
  private track<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TRACKED_AUDIT_KEYS) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  listSessions(): RemoteAccessSession[] {
    this.maybePrune(this.now());
    return this.options.store.listRemoteAccessSessions();
  }

  private cacheSession(token: string, session: RemoteAccessSessionRecord): void {
    this.sessionCache.delete(token);
    this.sessionCache.set(token, session);
    while (this.sessionCache.size > 128) {
      const oldest = this.sessionCache.keys().next();
      if (oldest.done) break;
      this.sessionCache.delete(oldest.value);
    }
  }

  revokeSession(sessionId: string, remoteAddress: string | null = null): boolean {
    const revokedAt = this.now();
    this.maybePrune(revokedAt);
    const revoked = this.options.store.revokeRemoteAccessSession(sessionId, revokedAt.toISOString());
    for (const [token, cached] of this.sessionCache) {
      if (cached.id === sessionId) this.sessionCache.delete(token);
    }
    this.lastSessionAudit.delete(sessionId);
    this.lastSessionTouchMs.delete(sessionId);
    if (revoked) {
      this.audit("session-revoked", "success", { sessionId, remoteAddress });
    }
    return revoked;
  }

  private maybePrune(now: Date): void {
    const nowMs = now.getTime();
    if (nowMs - this.lastCleanupAt < this.cleanupIntervalMs) {
      return;
    }
    this.lastCleanupAt = nowMs;
    const retainedAfter = new Date(nowMs - this.recordRetentionMs).toISOString();
    this.options.store.pruneRemoteAccessRecords({
      expiredPairingGrantBefore: now.toISOString(),
      securityAuditBefore: retainedAfter,
      commandReplayBefore: new Date(nowMs - COMMAND_REPLAY_MS).toISOString(),
      sessionExpiredAt: now.toISOString(),
    });
  }

  /**
   * The cookie that carries this host's browser session. Cookies ignore ports, so two hosts on one
   * computer (127.0.0.1:47831 and :47832, or one MagicDNS name on 443 and 8443) would replace each
   * other's session under one name. The credential key belongs to one data folder, so its digest
   * gives each host a stable name of its own.
   */
  sessionCookieName(): string {
    this.cookieName ??= `${REMOTE_ACCESS_SESSION_COOKIE}_${createHmac("sha256", this.options.credentialKey)
      .update("buildwarden:session-cookie:v1")
      .digest("hex")
      .slice(0, 16)}`;
    return this.cookieName;
  }

  private hashCredential(kind: "pairing" | "session", credential: string): string {
    return createHmac("sha256", this.options.credentialKey)
      .update(`buildwarden:${kind}:v1:`)
      .update(credential)
      .digest("hex");
  }

  private audit(
    event: RemoteAccessAuditRecord["event"],
    outcome: RemoteAccessAuditRecord["outcome"],
    context: Partial<Pick<RemoteAccessAuditRecord, "sessionId" | "pairingGrantId" | "remoteAddress" | "details">>,
  ): void {
    this.options.store.addRemoteAccessAuditRecord({
      id: randomUUID(),
      event,
      outcome,
      sessionId: context.sessionId ?? null,
      pairingGrantId: context.pairingGrantId ?? null,
      remoteAddress: context.remoteAddress ?? null,
      details: context.details ?? null,
      createdAt: this.now().toISOString(),
    });
  }
}

export interface RemoteOperationErrorContext {
  method: string;
  requestId: string;
  error: unknown;
}

export interface RemoteIdempotencyStore {
  createRemoteCommandIdempotency(record: RemoteCommandIdempotencyRecord): boolean;
  getRemoteCommandIdempotency(sessionId: string, idempotencyKey: string): RemoteCommandIdempotencyRecord | null;
  completeRemoteCommandIdempotency(
    sessionId: string,
    idempotencyKey: string,
    responseJson: string,
    completedAt: string,
  ): boolean;
}

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .toSorted((left, right) => left.localeCompare(right))
      .map((key) => [JSON.stringify(key), canonicalJson(value[key])].join(":"));
    return ["{", entries.join(","), "}"].join("");
  }
  return JSON.stringify(value) ?? "null";
};

const remoteCommandRequestHash = (method: string, args: unknown[]): string =>
  createHash("sha256").update(canonicalJson({ method, args })).digest("hex");

export class RemoteOperationRegistry {
  private readonly handlers = new Map<RemoteApiMethod, RegisteredRemoteOperation>();

  constructor(
    private readonly onOperationError?: (context: RemoteOperationErrorContext) => void,
    private readonly idempotencyStore?: RemoteIdempotencyStore,
  ) {}

  register<Method extends RemoteApiMethod>(
    method: Method,
    handler: RemoteOperationHandler<Method>,
    validateArgs: RemoteOperationArgsValidator<Method>,
    requiredScope: RemoteAccessScope | readonly RemoteAccessScope[] = "state:read",
    mutating = false,
  ): void {
    this.handlers.set(method, {
      handler: handler as unknown as UntypedRemoteOperationHandler,
      validateArgs: validateArgs as UntypedRemoteOperationArgsValidator,
      requiredScopes: Array.isArray(requiredScope) ? requiredScope : [requiredScope],
      mutating,
    });
  }

  has(method: RemoteApiMethod): boolean {
    return this.handlers.has(method);
  }

  invoke<Method extends RemoteApiMethod>(
    method: Method,
    args: RemoteApiMethodArgs<Method>,
  ): Promise<RemoteApiMethodResult<Method>> {
    const operation = this.handlers.get(method);
    if (!operation) {
      return Promise.reject(new Error(`Remote operation is not registered: ${method}`));
    }
    return operation.handler(...args as unknown[]) as Promise<RemoteApiMethodResult<Method>>;
  }

  async dispatch(
    payload: unknown,
    scopes: readonly RemoteAccessScope[] = [],
    sessionId?: string,
  ): Promise<RemoteRpcResponse> {
    const parsed = parseRemoteRpcRequest(payload);
    if (!parsed.ok) {
      return errorResponse(parsed.requestId, parsed.code, parsed.message);
    }

    const { request } = parsed;
    const operation = this.handlers.get(request.method);
    if (!operation) {
      return errorResponse(request.requestId, "method-not-found", "The requested operation is not available.");
    }
    const missingScopes = operation.requiredScopes.filter((scope) => !scopes.includes(scope));
    if (missingScopes.length > 0) {
      return errorResponse(
        request.requestId,
        "forbidden",
        `The session is missing required scope${missingScopes.length === 1 ? "" : "s"}: ${missingScopes.join(", ")}.`,
      );
    }
    if (!operation.validateArgs(request.args)) {
      return errorResponse(request.requestId, "invalid-request", "The operation arguments are invalid.");
    }

    let persistedCommand: { sessionId: string; idempotencyKey: string } | null = null;
    if (operation.mutating) {
      if (!request.idempotencyKey || !sessionId || !this.idempotencyStore) {
        return errorResponse(
          request.requestId,
          "idempotency-required",
          "A persisted idempotency key is required for this command.",
        );
      }
      const requestHash = remoteCommandRequestHash(request.method, request.args);
      const created = this.idempotencyStore.createRemoteCommandIdempotency({
        sessionId,
        idempotencyKey: request.idempotencyKey,
        method: request.method,
        requestHash,
        responseJson: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      });
      if (!created) {
        const existing = this.idempotencyStore.getRemoteCommandIdempotency(sessionId, request.idempotencyKey);
        if (!existing || existing.method !== request.method || existing.requestHash !== requestHash) {
          return errorResponse(request.requestId, "idempotency-conflict", "The idempotency key belongs to another command.");
        }
        if (!existing.responseJson && existing.completedAt) {
          return errorResponse(request.requestId, "idempotency-conflict", "This command already completed. Its replay result has expired.");
        }
        if (!existing.responseJson && Date.parse(existing.createdAt) < Date.now() - COMMAND_REPLAY_MS) {
          return errorResponse(request.requestId, "idempotency-conflict", "The outcome of this earlier command is unknown. Check its state before trying again.");
        }
        if (!existing.responseJson) {
          return errorResponse(request.requestId, "command-in-progress", "The command is already in progress.");
        }
        try {
          const replay = JSON.parse(existing.responseJson) as unknown;
          if (!isRemoteRpcResponse(replay)) {
            throw new Error("Invalid persisted response.");
          }
          return { ...replay, requestId: request.requestId };
        } catch {
          return errorResponse(request.requestId, "idempotency-conflict", "The persisted command response is invalid.");
        }
      }
      persistedCommand = { sessionId, idempotencyKey: request.idempotencyKey };
    }

    let response: RemoteRpcResponse;
    try {
      const result = await operation.handler(...request.args);
      response = {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        requestId: request.requestId,
        ok: true,
        result: result === undefined ? null : result,
      };
    } catch (error) {
      this.onOperationError?.({ method: request.method, requestId: request.requestId, error });
      response = errorResponse(request.requestId, "operation-failed", "The operation failed.");
    }
    if (persistedCommand && this.idempotencyStore) {
      const completed = this.idempotencyStore.completeRemoteCommandIdempotency(
        persistedCommand.sessionId,
        persistedCommand.idempotencyKey,
        JSON.stringify(response),
        new Date().toISOString(),
      );
      if (!completed) {
        const error = new Error("The completed remote command response could not be persisted.");
        this.onOperationError?.({ method: request.method, requestId: request.requestId, error });
        return errorResponse(
          request.requestId,
          "operation-failed",
          "The command completed, but its replay result could not be persisted.",
        );
      }
    }
    return response;
  }
}

type ParsedRemoteRpcRequest =
  | { ok: true; request: RemoteRpcRequest }
  | { ok: false; requestId: string; code: RemoteRpcErrorCode; message: string };

const errorResponse = (requestId: string, code: RemoteRpcErrorCode, message: string): RemoteRpcResponse => ({
  protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
  requestId,
  ok: false,
  error: { code, message },
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const REMOTE_RPC_ERROR_CODES = new Set<RemoteRpcErrorCode>([
  "invalid-request",
  "protocol-mismatch",
  "method-not-found",
  "forbidden",
  "idempotency-required",
  "idempotency-conflict",
  "command-in-progress",
  "operation-failed",
]);

const isRemoteRpcResponse = (value: unknown): value is RemoteRpcResponse => {
  if (!isPlainObject(value) || value.protocolVersion !== REMOTE_ACCESS_PROTOCOL_VERSION ||
      typeof value.requestId !== "string" || typeof value.ok !== "boolean") {
    return false;
  }
  if (value.ok) {
    return "result" in value;
  }
  return isPlainObject(value.error) && typeof value.error.code === "string" &&
    REMOTE_RPC_ERROR_CODES.has(value.error.code as RemoteRpcErrorCode) && typeof value.error.message === "string";
};

const isRequestId = (value: unknown): value is string =>
  typeof value === "string" && REQUEST_ID_PATTERN.test(value);

const parseRemoteRpcRequest = (payload: unknown): ParsedRemoteRpcRequest => {
  if (!isPlainObject(payload)) {
    return { ok: false, requestId: "", code: "invalid-request", message: "Expected a JSON object." };
  }

  const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
  if (!isRequestId(requestId)) {
    return { ok: false, requestId, code: "invalid-request", message: "A valid requestId is required." };
  }
  if (payload.protocolVersion !== REMOTE_ACCESS_PROTOCOL_VERSION) {
    return { ok: false, requestId, code: "protocol-mismatch", message: "Unsupported protocol version." };
  }
  if (typeof payload.method !== "string" || !payload.method || payload.method.length > 128) {
    return { ok: false, requestId, code: "invalid-request", message: "A valid method is required." };
  }
  if (!Array.isArray(payload.args)) {
    return { ok: false, requestId, code: "invalid-request", message: "args must be an array." };
  }
  if (
    payload.idempotencyKey !== undefined &&
    (typeof payload.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(payload.idempotencyKey))
  ) {
    return { ok: false, requestId, code: "invalid-request", message: "The idempotencyKey is invalid." };
  }

  return {
    ok: true,
    request: {
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      requestId,
      method: payload.method as RemoteApiMethod,
      args: payload.args,
      ...(typeof payload.idempotencyKey === "string" ? { idempotencyKey: payload.idempotencyKey } : {}),
    },
  };
};

type HttpContentEncoding = "br" | "gzip";

const acceptedContentEncoding = (header: string | string[] | undefined): HttpContentEncoding | null => {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  const qualities = new Map<string, number>();
  for (const token of raw.split(",")) {
    const [namePart, ...parameters] = token.trim().toLowerCase().split(";");
    const name = namePart?.trim();
    if (!name) continue;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?)$/.exec(parameter.trim());
      if (match) quality = Number(match[1]);
    }
    qualities.set(name, Math.max(qualities.get(name) ?? 0, quality));
  }
  const wildcardQuality = qualities.get("*") ?? 0;
  const brotliQuality = qualities.get("br") ?? wildcardQuality;
  const gzipQuality = qualities.get("gzip") ?? wildcardQuality;
  if (brotliQuality <= 0 && gzipQuality <= 0) return null;
  return brotliQuality >= gzipQuality ? "br" : "gzip";
};

const appendVaryHeader = (response: ServerResponse, value: string): string => {
  const existing = response.getHeader("Vary");
  const values = (Array.isArray(existing) ? existing.join(",") : String(existing ?? ""))
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!values.some((entry) => entry.toLowerCase() === value.toLowerCase())) values.push(value);
  return values.join(", ");
};

const compressBody = async (body: Buffer, encoding: HttpContentEncoding): Promise<Buffer> =>
  encoding === "br"
    ? brotliCompressAsync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
    : gzipAsync(body, { level: 6 });

const writeJson = (
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void => {
  const serialized = Buffer.from(JSON.stringify(body));
  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  const encoding = serialized.byteLength >= MIN_COMPRESSIBLE_RESPONSE_BYTES
    ? acceptedContentEncoding(response.req.headers["accept-encoding"])
    : null;
  if (!encoding) {
    response.writeHead(statusCode, { ...baseHeaders, "Content-Length": String(serialized.byteLength) });
    response.end(serialized);
    return;
  }

  void compressBody(serialized, encoding).then((compressed) => {
    if (response.destroyed) return;
    const useCompressed = compressed.byteLength < serialized.byteLength;
    response.writeHead(statusCode, {
      ...baseHeaders,
      "Content-Length": String(useCompressed ? compressed.byteLength : serialized.byteLength),
      "Vary": appendVaryHeader(response, "Accept-Encoding"),
      ...(useCompressed ? { "Content-Encoding": encoding } : {}),
    });
    response.end(useCompressed ? compressed : serialized);
  }).catch(() => {
    if (response.destroyed) return;
    response.writeHead(statusCode, { ...baseHeaders, "Content-Length": String(serialized.byteLength) });
    response.end(serialized);
  });
};

const normalizedRequestOrigin = (originHeader: string | undefined): string | null => {
  if (!originHeader) return null;
  try {
    const origin = new URL(originHeader);
    return origin.protocol === "http:" || origin.protocol === "https:" ? origin.origin : null;
  } catch {
    return null;
  }
};

type AllowedRequestOrigin = { clientOrigin: string | null; corsOrigin: string | null };

const resolveAllowedRequestOrigin = (
  originHeader: string | undefined,
  hostHeader: string | undefined,
  trustedWebOrigins: readonly string[],
): AllowedRequestOrigin | null => {
  if (!originHeader) return { clientOrigin: null, corsOrigin: null };
  if (!hostHeader) return null;
  const origin = normalizedRequestOrigin(originHeader);
  if (!origin) return null;
  const parsedOrigin = new URL(origin);
  if (parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
    return { clientOrigin: null, corsOrigin: null };
  }
  const trusted = trustedWebOrigins.some((candidate) => candidate === origin);
  return trusted ? { clientOrigin: origin, corsOrigin: origin } : null;
};

const applyCorsHeaders = (response: ServerResponse, origin: string, request: IncomingMessage): void => {
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-BuildWarden-Protocol-Version");
  response.setHeader("Access-Control-Max-Age", "600");
  response.setHeader("Vary", "Origin, Access-Control-Request-Private-Network");
  if (request.method === "OPTIONS" &&
      firstHeaderValue(request.headers["access-control-request-private-network"]) === "true") {
    response.setHeader("Access-Control-Allow-Private-Network", "true");
  }
};

const CORS_API_PATHS = new Set<string>([
  REMOTE_ACCESS_HEALTH_PATH,
  REMOTE_ACCESS_LEGACY_HEALTH_PATH,
  REMOTE_ACCESS_INFO_PATH,
  REMOTE_ACCESS_PAIRING_PATH,
  REMOTE_ACCESS_SESSION_PATH,
  REMOTE_ACCESS_RPC_PATH,
]);

const getCookie = (request: IncomingMessage, name: string): string | null => {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) {
    return null;
  }
  for (const pair of cookieHeader.split(";")) {
    const separatorIndex = pair.indexOf("=");
    if (separatorIndex < 0 || pair.slice(0, separatorIndex).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(pair.slice(separatorIndex + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
};

/**
 * A bearer token, this host's own cookie, or the shared cookie name every host used before names
 * were per host. A shared cookie set by another host simply fails authentication here.
 */
const getSessionCredential = (request: IncomingMessage, cookieName: string): { token: string | null; cookieName: string | null } => {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ")) {
    return { token: authorization.slice("Bearer ".length).trim() || null, cookieName: null };
  }
  const own = getCookie(request, cookieName);
  if (own) return { token: own, cookieName };
  const legacy = getCookie(request, REMOTE_ACCESS_SESSION_COOKIE);
  return { token: legacy, cookieName: legacy ? REMOTE_ACCESS_SESSION_COOKIE : null };
};

const getSessionToken = (request: IncomingMessage, cookieName: string): string | null =>
  getSessionCredential(request, cookieName).token;

const sessionCookie = (cookieName: string, token: string, expiresAt: string, secure: boolean): string => {
  const maxAgeSeconds = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return [
    `${cookieName}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${String(maxAgeSeconds)}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
};

const expiredSessionCookie = (cookieName: string): string =>
  `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

/**
 * Derives CSP host wildcards scoped strictly to this host's own Tailscale tailnet suffix
 * (e.g. `my-box.tail1a2b.ts.net` -> `*.tail1a2b.ts.net:*`) so federated multi-host pages
 * can reach sibling machines on the same tailnet without opening CSP to every `*.ts.net`
 * tailnet on the internet.
 */
const tailnetCspHostPatterns = (trustedProxyHosts: readonly string[]): string[] => {
  const suffixes = new Set<string>();
  for (const authority of trustedProxyHosts) {
    try {
      const hostname = new URL(`https://${authority}`).hostname.toLowerCase();
      const labels = hostname.split(".");
      // MagicDNS hostnames have the form `<machine>.<tailnet>.ts.net` (>= 4 labels).
      if (labels.length >= 4 && labels[labels.length - 2] === "ts" && labels[labels.length - 1] === "net") {
        const tailnetSuffix = labels.slice(1).join(".");
        if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(tailnetSuffix)) {
          suffixes.add(tailnetSuffix);
        }
      }
    } catch {
      // Ignore malformed proxy authorities.
    }
  }
  return [...suffixes].map((suffix) => `*.${suffix}:*`);
};

const writeStaticResponse = (
  response: ServerResponse,
  statusCode: number,
  contentType: string,
  contentLength: number,
  body: Buffer | undefined,
  cacheControl: string,
  contentEncoding?: HttpContentEncoding,
  etag?: string,
  trustedProxyHosts: readonly string[] = [],
): void => {
  const tailnetHosts = tailnetCspHostPatterns(trustedProxyHosts);
  const connectSources = ["'self'", ...tailnetHosts.flatMap((pattern) => [`https://${pattern}`, `wss://${pattern}`])];
  const frameSources = ["'self'", ...tailnetHosts.map((pattern) => `https://${pattern}`)];
  response.writeHead(statusCode, {
    "Cache-Control": cacheControl,
    ...(etag ? { ETag: etag } : {}),
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      // Network images are rendered only after per-URL user consent in ResponseImage.
      "img-src 'self' https: http: data: blob:",
      "font-src 'self' data:",
      "manifest-src 'self'",
      `connect-src ${connectSources.join(" ")}`,
      `frame-src ${frameSources.join(" ")}`,
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
    "Content-Length": String(contentLength),
    "Content-Type": contentType,
    ...(contentEncoding ? { "Content-Encoding": contentEncoding, "Vary": appendVaryHeader(response, "Accept-Encoding") } : {}),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  response.end(body);
};

const isAllowedHostHeader = (
  hostHeader: string | undefined,
  expectedPort: number | undefined,
  trustedProxyHosts: readonly string[],
): boolean => {
  if (!hostHeader) {
    return false;
  }
  try {
    const url = new URL(`http://${hostHeader}`);
    const hostname = url.hostname.toLowerCase();
    const loopback = hostname === REMOTE_ACCESS_LOOPBACK_HOST || hostname === "localhost" || hostname === "[::1]";
    if (loopback) return expectedPort === undefined || url.port === String(expectedPort);
    // An HTTPS authority: a host on 443 is matched with or without its port, other ports must match.
    const authority = new URL(`https://${hostHeader}`);
    return trustedProxyHosts.some((candidate) => {
      const trusted = new URL(`https://${candidate}`);
      return trusted.hostname.toLowerCase() === hostname && trusted.port === authority.port;
    });
  } catch {
    return false;
  }
};

class RequestBodyError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 413,
  ) {
    super(message);
  }
}

const readJsonBody = async (request: IncomingMessage, maximumBytes = MAX_REQUEST_BODY_BYTES): Promise<unknown> => {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new RequestBodyError("Request body is too large.", 413);
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buffer.length;
    if (totalBytes > maximumBytes) {
      throw new RequestBodyError("Request body is too large.", 413);
    }
    chunks.push(buffer);
  }
  try {
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) as unknown : null;
  } catch {
    throw new RequestBodyError("Invalid JSON request body.", 400);
  }
};

const firstHeaderValue = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

const requestedProtocolVersion = (request: IncomingMessage, url: URL): string | undefined =>
  firstHeaderValue(request.headers["x-buildwarden-protocol-version"]) ?? url.searchParams.get("protocolVersion") ?? undefined;

export interface RemoteAccessServerInfo {
  host: typeof REMOTE_ACCESS_LOOPBACK_HOST;
  port: number;
  baseUrl: string;
  startedAt: string;
}

export interface RemoteHostEventSource {
  subscribe(listener: (event: RemoteStreamEvent) => void): () => void;
}

export interface RemoteAccessServerOptions {
  appVersion: string;
  operations: RemoteOperationRegistry;
  auth: RemoteAuthService;
  staticRoot?: string;
  events?: RemoteHostEventSource;
  port?: number;
  /** Ports tried in order when `port` is already in use. Empty or absent makes a taken port fatal. */
  alternativePorts?: readonly number[];
  capabilities?: RemoteAccessServerCapability[];
  authentication?: RemoteAccessHealth["authentication"];
  /** Exact MagicDNS hosts, with `:port` unless it is 443, whose HTTPS traffic a verified loopback-only proxy forwards. */
  trustedProxyHosts?: () => readonly string[];
  /** Exact hosted HTTPS origins allowed to call the API through that proxy. */
  trustedWebOrigins?: () => readonly string[];
  webSocketAuthenticationTimeoutMs?: number;
  webSocketHeartbeatMs?: number;
  onServerError?: (error: unknown) => void;
  onBrowserInput?: (runId: string, input: RunBrowserInput) => Promise<void>;
  onBrowserSubscriptionChange?: (previousRunIds: readonly string[], nextRunIds: readonly string[]) => void;
  /** The frame document of a visual reply for a signed ticket, or null when the ticket is not valid. */
  resolveVisualReplyFrame?: (ticket: string) => string | null;
  /**
   * Serves MCP (Streamable HTTP, JSON responses) at `/mcp` for agents outside the app. Requests
   * authenticate with a remote access session like RPC; the handler answers one JSON-RPC message,
   * or null for a notification.
   */
  mcp?: {
    handle(message: unknown, session: { id: string; scopes: readonly RemoteAccessScope[] }): Promise<Record<string, unknown> | null>;
  };
}

const isRunEventPayload = (value: unknown): boolean =>
  isPlainObject(value) &&
  typeof value.runId === "string" &&
  typeof value.type === "string" &&
  typeof value.title === "string" &&
  typeof value.content === "string" &&
  typeof value.createdAt === "string" &&
  (value.metadata === undefined || isPlainObject(value.metadata));

const isRunForgeRequestSummary = (value: unknown): boolean =>
  isPlainObject(value) &&
  (value.provider === "github" || value.provider === "gitlab") &&
  Number.isSafeInteger(value.number) && Number(value.number) > 0 &&
  typeof value.title === "string" &&
  typeof value.url === "string" &&
  (value.state === "open" || value.state === "closed" || value.state === "merged") &&
  ["ready", "pending", "blocked", "merged", "closed", "unavailable"].includes(String(value.readiness)) &&
  typeof value.draft === "boolean" &&
  typeof value.sourceBranch === "string" &&
  typeof value.targetBranch === "string" &&
  typeof value.lastSyncedAt === "string" &&
  typeof value.stale === "boolean";

const isForgeEventPayload = (value: unknown): boolean =>
  isPlainObject(value) &&
  typeof value.runId === "string" &&
  typeof value.projectId === "string" &&
  (value.forgeRequest === null || isRunForgeRequestSummary(value.forgeRequest));

const isOrchestrationEventPayload = (value: unknown): boolean =>
  isPlainObject(value) &&
  typeof value.projectId === "string" &&
  typeof value.coordinatorRunId === "string" &&
  typeof value.orchestrationId === "string" &&
  (value.taskId === undefined || value.taskId === null || typeof value.taskId === "string") &&
  ["active", "waiting", "paused", "attention", "deleting", "deletion-failed", "completed", "cancelled", "failed"]
    .includes(String(value.status)) &&
  Number.isSafeInteger(value.sequence) && Number(value.sequence) >= 0 &&
  (value.deletedRunIds === undefined || (Array.isArray(value.deletedRunIds) && value.deletedRunIds.every((runId) => typeof runId === "string")));

const isProviderCliUpdatesEventPayload = (value: unknown): boolean =>
  isPlainObject(value) && typeof value.enabled === "boolean" && typeof value.notify === "boolean" &&
  typeof value.checking === "boolean" && (value.lastCheckedAt === null || typeof value.lastCheckedAt === "string") &&
  Array.isArray(value.providers) && value.providers.every((provider) =>
    isPlainObject(provider) && typeof provider.providerType === "string" && typeof provider.label === "string" &&
    typeof provider.state === "string" && typeof provider.canAutoUpdate === "boolean" && typeof provider.inUse === "boolean");

const isRemoteEventPayload = (event: RemoteStreamEventType, payload: unknown): boolean => {
  if (event === "run-organization") return isPlainObject(payload) && typeof payload.changedAt === "string";
  if (event === "run") return isRunEventPayload(payload);
  if (event === "chat") return isRunEventPayload(payload) && isPlainObject(payload) && typeof payload.chatId === "string";
  if (event === "warning") {
    return isPlainObject(payload) && typeof payload.title === "string" && typeof payload.message === "string" &&
      (payload.detail === undefined || typeof payload.detail === "string");
  }
  if (event === "loop") {
    return isPlainObject(payload) && typeof payload.loopId === "string" && typeof payload.projectId === "string";
  }
  if (event === "automation") {
    return isPlainObject(payload) && typeof payload.workflowRunId === "string" && typeof payload.automationId === "string" &&
      typeof payload.projectId === "string";
  }
  if (event === "terminal-data") {
    return isPlainObject(payload) && typeof payload.sessionId === "string" && typeof payload.data === "string";
  }
  if (event === "terminal-exit") {
    return isPlainObject(payload) && typeof payload.sessionId === "string" && Number.isInteger(payload.exitCode);
  }
  if (event === "browser") {
    return isPlainObject(payload) && typeof payload.runId === "string" &&
      (payload.type === "state" || payload.type === "selection-ready" || payload.type === "frame" || payload.type === "error");
  }
  if (event === "forge") return isForgeEventPayload(payload);
  if (event === "orchestration") return isOrchestrationEventPayload(payload);
  if (event === "provider-cli-updates") return isProviderCliUpdatesEventPayload(payload);
  if (event === "owned-processes") {
    return isPlainObject(payload) && isPlainObject(payload.owner) && typeof payload.owner.id === "string" &&
      (payload.owner.kind === "run" || payload.owner.kind === "chat") && Array.isArray(payload.processes);
  }
  return isPlainObject(payload) && typeof payload.projectId === "string" && typeof payload.taskId === "string" &&
    (payload.status === "open" || payload.status === "in_progress" || payload.status === "in_review" || payload.status === "done");
};

const isOptionalBoundedNumber = (value: unknown, minimum: number, maximum: number): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum);
const isBoundedNumber = (value: unknown, minimum: number, maximum: number): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;

const isRunBrowserInput = (value: unknown): value is RunBrowserInput => {
  if (!isPlainObject(value) || typeof value.type !== "string") return false;
  if (value.type === "mouse") {
    return ["mouseMoved", "mousePressed", "mouseReleased"].includes(String(value.eventType)) &&
      isBoundedNumber(value.x, 0, 4_096) && isBoundedNumber(value.y, 0, 4_096) &&
      [undefined, "none", "left", "middle", "right"].includes(value.button as string | undefined) &&
      isOptionalBoundedNumber(value.clickCount, 0, 3) && isOptionalBoundedNumber(value.modifiers, 0, 255);
  }
  if (value.type === "wheel") {
    return isBoundedNumber(value.x, 0, 4_096) && isBoundedNumber(value.y, 0, 4_096) &&
      typeof value.deltaX === "number" && Number.isFinite(value.deltaX) && Math.abs(value.deltaX) <= 10_000 &&
      typeof value.deltaY === "number" && Number.isFinite(value.deltaY) && Math.abs(value.deltaY) <= 10_000 &&
      isOptionalBoundedNumber(value.modifiers, 0, 255);
  }
  if (value.type === "key") {
    return ["keyDown", "keyUp", "rawKeyDown"].includes(String(value.eventType)) &&
      typeof value.key === "string" && value.key.length <= 128 &&
      (value.code === undefined || (typeof value.code === "string" && value.code.length <= 128)) &&
      (value.text === undefined || (typeof value.text === "string" && value.text.length <= 8_192)) &&
      isOptionalBoundedNumber(value.modifiers, 0, 255);
  }
  return (value.type === "text" || value.type === "paste") && typeof value.text === "string" && value.text.length <= 8_192;
};

const parseWebSocketClientMessage = (
  payload: unknown,
): { ok: true; message: RemoteWebSocketClientMessage } | { ok: false; requestId: string; code: "invalid-message" | "protocol-mismatch"; message: string } => {
  if (!isPlainObject(payload)) {
    return { ok: false, requestId: "", code: "invalid-message", message: "Expected a JSON object." };
  }
  const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
  if (!isRequestId(requestId)) {
    return { ok: false, requestId, code: "invalid-message", message: "A valid requestId is required." };
  }
  if (payload.protocolVersion !== REMOTE_ACCESS_PROTOCOL_VERSION) {
    return { ok: false, requestId, code: "protocol-mismatch", message: "Unsupported protocol version." };
  }
  if (payload.type === "authenticate") {
    if (typeof payload.token !== "string" || payload.token.length < 16 || payload.token.length > 512) {
      return { ok: false, requestId, code: "invalid-message", message: "A valid session token is required." };
    }
    return {
      ok: true,
      message: { protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "authenticate", requestId, token: payload.token },
    };
  }
  if (payload.type === "ping") {
    return { ok: true, message: { protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "ping", requestId } };
  }
  if (payload.type === "browser-input") {
    if (typeof payload.runId !== "string" || payload.runId.length < 1 || payload.runId.length > 128 || !isRunBrowserInput(payload.input)) {
      return { ok: false, requestId, code: "invalid-message", message: "Invalid browser input." };
    }
    return {
      ok: true,
      message: { protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "browser-input", requestId, runId: payload.runId, input: payload.input },
    };
  }
  if (payload.type !== "subscribe" || !Array.isArray(payload.events)) {
    return { ok: false, requestId, code: "invalid-message", message: "Expected a subscribe or ping message." };
  }
  if (!payload.events.every((event): event is RemoteStreamEventType => typeof event === "string" && REMOTE_STREAM_EVENT_SET.has(event))) {
    return { ok: false, requestId, code: "invalid-message", message: "One or more event subscriptions are invalid." };
  }
  const events = [...new Set(payload.events)];
  if (payload.browserRunIds !== undefined && (!Array.isArray(payload.browserRunIds) ||
    !payload.browserRunIds.every((runId) => typeof runId === "string" && runId.length > 0 && runId.length <= 128))) {
    return { ok: false, requestId, code: "invalid-message", message: "Invalid browser run filters." };
  }
  const browserRunIds = Array.isArray(payload.browserRunIds) ? [...new Set(payload.browserRunIds as string[])] : [];
  if (events.includes("browser") && (browserRunIds.length < 1 || browserRunIds.length > MAX_BROWSER_RUN_FILTERS)) {
    return { ok: false, requestId, code: "invalid-message", message: "Browser subscriptions require one to eight run filters." };
  }
  return {
    ok: true,
    message: { protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "subscribe", requestId, events, ...(browserRunIds.length ? { browserRunIds } : {}) },
  };
};

const validateServerMessage = (message: RemoteWebSocketServerMessage): boolean => {
  if (message.protocolVersion !== REMOTE_ACCESS_PROTOCOL_VERSION) return false;
  if (message.type === "hello") {
    return message.info.protocolVersion === REMOTE_ACCESS_PROTOCOL_VERSION && message.info.apiVersion === "v1";
  }
  if (message.type === "event") {
    return Number.isSafeInteger(message.sequence) && message.sequence > 0 && isRemoteEventPayload(message.event, message.payload);
  }
  if (message.type === "authenticated") {
    return isRequestId(message.requestId) && typeof message.session.id === "string" &&
      Array.isArray(message.session.scopes) && typeof message.session.expiresAt === "string";
  }
  if (!isRequestId(message.requestId)) return false;
  if (message.type === "subscribed") {
    return message.events.every((event) => REMOTE_STREAM_EVENT_SET.has(event)) &&
      (message.browserRunIds === undefined || (message.browserRunIds.length <= MAX_BROWSER_RUN_FILTERS && message.browserRunIds.every((runId) => typeof runId === "string")));
  }
  return message.type === "pong" || (message.type === "error" && typeof message.message === "string");
};

/** Browser frames already contain JPEG bytes encoded as base64; recompressing them is CPU-heavy with negligible gain. */
export const shouldCompressRemoteWebSocketMessage = (message: RemoteWebSocketServerMessage): boolean =>
  message.type !== "event" || message.event !== "browser" ||
  (message.payload as RemoteStreamEventPayloadMap["browser"]).type !== "frame";

const REMOTE_INTERNAL_METADATA_KEYS = new Set(["providerSessionRuntime", "resumeCheckpoint"]);

const truncateRemoteLiveText = (value: string, maximumBytes: number): string => {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maximumBytes) return value;
  const suffix = "\n\n… live preview truncated; full content is available after refresh.";
  const keepBytes = Math.max(0, maximumBytes - Buffer.byteLength(suffix));
  const head = new StringDecoder("utf8").write(encoded.subarray(0, keepBytes));
  return `${head}${suffix}`;
};

const projectRemoteMetadata = (metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (!metadata) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (REMOTE_INTERNAL_METADATA_KEYS.has(key) || key === "attachments") continue;
    projected[key] = typeof value === "string"
      ? truncateRemoteLiveText(value, MAX_REMOTE_LIVE_METADATA_STRING_BYTES)
      : value;
  }
  if (Array.isArray(metadata.attachments)) {
    const attachmentNames = metadata.attachments.flatMap((attachment) =>
      isPlainObject(attachment) && typeof attachment.fileName === "string" && attachment.fileName.trim()
        ? [attachment.fileName.trim()]
        : []);
    if (attachmentNames.length > 0) projected.attachmentNames = attachmentNames;
  }
  return projected;
};

const projectRemoteStep = <Step extends { eventType: string; content: string; metadataJson: string }>(step: Step): Step => {
  let metadata: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(step.metadataJson || "{}") as unknown;
    metadata = isPlainObject(parsed) ? parsed : undefined;
  } catch {
    metadata = undefined;
  }
  const shouldLimitContent = step.eventType === "tool-result" || step.eventType === "tool-progress";
  return {
    ...step,
    content: shouldLimitContent
      ? truncateRemoteLiveText(step.content, MAX_REMOTE_LIVE_TOOL_CONTENT_BYTES)
      : step.content,
    metadataJson: JSON.stringify(projectRemoteMetadata(metadata) ?? {}),
  };
};

/**
 * Removes host-only and duplicated data from live remote events. Persisted records and desktop IPC
 * remain lossless; remote clients retrieve the complete detail on terminal events and reconnect.
 */
export const projectRemoteStreamEvent = (event: RemoteStreamEvent): RemoteStreamEvent => {
  if (event.event === "run") {
    const payload = event.payload;
    if (!payload.step) return event;
    const withoutRun = { ...payload };
    delete withoutRun.run;
    return {
      event: "run",
      payload: {
        ...withoutRun,
        content: "",
        metadata: projectRemoteMetadata(payload.metadata),
        step: projectRemoteStep(payload.step),
      },
    };
  }
  if (event.event === "chat") {
    const payload = event.payload;
    if (!payload.step) return event;
    const keepChat = payload.type === "status"
      || payload.type === "error"
      || payload.chat?.status === "completed"
      || payload.chat?.status === "failed"
      || payload.chat?.status === "cancelled";
    const basePayload = { ...payload };
    if (!keepChat) delete basePayload.chat;
    return {
      event: "chat",
      payload: {
        ...basePayload,
        content: "",
        metadata: projectRemoteMetadata(payload.metadata),
        step: projectRemoteStep(payload.step),
      },
    };
  }
  return event;
};

const rejectUpgrade = (socket: Duplex, statusCode: number, statusText: string, message: string): void => {
  const body = JSON.stringify({ error: message });
  socket.write([
    `HTTP/1.1 ${String(statusCode)} ${statusText}`,
    "Connection: close",
    "Content-Type: application/json; charset=utf-8",
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    "",
    body,
  ].join("\r\n"));
  socket.destroy();
};

export class RemoteAccessServer {
  private server: Server | null = null;
  private webSocketServer: WebSocketServer | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private info: RemoteAccessServerInfo | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private startPromise: Promise<RemoteAccessServerInfo> | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly pairingAttempts = new Map<string, number[]>();
  private sequence = 0;
  private readonly staticCompressionCache = new Map<string, Buffer>();
  private staticCompressionCacheBytes = 0;

  constructor(private readonly options: RemoteAccessServerOptions) {}

  getInfo(): RemoteAccessServerInfo | null {
    return this.info;
  }

  start(): Promise<RemoteAccessServerInfo> {
    if (this.stopPromise) {
      return this.stopPromise.then(() => this.start());
    }
    if (this.info) {
      return Promise.resolve(this.info);
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const startPromise = this.lifecycleTail.then(() => this.info ?? this.startNow());
    this.startPromise = startPromise;
    this.lifecycleTail = startPromise.then(() => undefined, () => undefined);
    void startPromise.then(
      () => {
        if (this.startPromise === startPromise) this.startPromise = null;
      },
      () => {
        if (this.startPromise === startPromise) this.startPromise = null;
      },
    );
    return startPromise;
  }

  private async startNow(): Promise<RemoteAccessServerInfo> {
    const startedAt = new Date().toISOString();
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, startedAt).catch((error) => {
        this.options.onServerError?.(error);
        if (!response.headersSent) {
          writeJson(response, 500, { error: "Internal server error." });
        } else {
          response.destroy();
        }
      });
    });
    const webSocketServer = new WebSocketServer({
      noServer: true,
      clientTracking: true,
      maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES,
      perMessageDeflate: {
        clientNoContextTakeover: true,
        concurrencyLimit: 4,
        serverNoContextTakeover: true,
        threshold: MIN_COMPRESSIBLE_WEBSOCKET_BYTES,
        zlibDeflateOptions: { level: 3 },
      },
    });
    webSocketServer.on("error", (error) => this.options.onServerError?.(error));
    const watched = new WeakSet<WebSocket>();
    const awaitingPong = new WeakSet<WebSocket>();
    const heartbeatTimer = setInterval(() => {
      for (const client of webSocketServer.clients) {
        if (!watched.has(client)) {
          watched.add(client);
          client.on("pong", () => awaitingPong.delete(client));
        } else if (awaitingPong.has(client)) {
          client.terminate();
          continue;
        }
        awaitingPong.add(client);
        client.ping();
      }
    }, this.options.webSocketHeartbeatMs ?? DEFAULT_WEBSOCKET_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
    server.on("upgrade", (request, socket, head) => this.handleUpgrade(request, socket, head, webSocketServer, startedAt));

    const ports = [this.options.port ?? DEFAULT_REMOTE_ACCESS_PORT, ...(this.options.alternativePorts ?? [])];
    for (const [index, port] of ports.entries()) {
      try {
        await new Promise<void>((resolve, reject) => {
          const handleError = (error: Error) => {
            server.off("listening", handleListening);
            reject(error);
          };
          const handleListening = () => {
            server.off("error", handleError);
            resolve();
          };
          server.once("error", handleError);
          server.once("listening", handleListening);
          server.listen(port, REMOTE_ACCESS_LOOPBACK_HOST);
        });
        break;
      } catch (error) {
        if (index < ports.length - 1 && (error as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
        clearInterval(heartbeatTimer);
        webSocketServer.close();
        throw error;
      }
    }

    const address = server.address() as AddressInfo;
    this.server = server;
    this.webSocketServer = webSocketServer;
    this.heartbeatTimer = heartbeatTimer;
    this.info = {
      host: REMOTE_ACCESS_LOOPBACK_HOST,
      port: address.port,
      baseUrl: `http://${REMOTE_ACCESS_LOOPBACK_HOST}:${String(address.port)}`,
      startedAt,
    };
    return this.info;
  }

  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const stopPromise = this.lifecycleTail.then(() => this.stopNow());
    this.stopPromise = stopPromise;
    this.lifecycleTail = stopPromise.then(() => undefined, () => undefined);
    void stopPromise.then(
      () => {
        if (this.stopPromise === stopPromise) this.stopPromise = null;
      },
      () => {
        if (this.stopPromise === stopPromise) this.stopPromise = null;
      },
    );
    return stopPromise;
  }

  private async stopNow(): Promise<void> {
    const server = this.server;
    const webSocketServer = this.webSocketServer;
    this.server = null;
    this.webSocketServer = null;
    this.info = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (webSocketServer) {
      for (const client of webSocketServer.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => webSocketServer.close(() => resolve()));
    }
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }

  private buildInfo(startedAt: string): RemoteAccessInfo {
    const capabilities = this.options.capabilities ?? [
      "rpc",
      ...(this.options.events ? REMOTE_ACCESS_SERVER_CAPABILITIES.filter((capability) => capability !== "rpc") : []),
    ];
    return {
      app: "buildwarden",
      appVersion: this.options.appVersion,
      apiVersion: "v1",
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      minProtocolVersion: REMOTE_ACCESS_MIN_PROTOCOL_VERSION,
      maxProtocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      scope: "loopback",
      authentication: "session",
      capabilities: [...new Set(capabilities)],
      endpoints: {
        health: REMOTE_ACCESS_HEALTH_PATH,
        info: REMOTE_ACCESS_INFO_PATH,
        rpc: REMOTE_ACCESS_RPC_PATH,
        events: REMOTE_ACCESS_WEBSOCKET_PATH,
      },
      startedAt,
    };
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse, startedAt: string): Promise<void> {
    if (!isAllowedHostHeader(request.headers.host, this.info?.port, this.options.trustedProxyHosts?.() ?? [])) {
      writeJson(response, 421, { error: "Loopback host required." });
      return;
    }
    const requestOrigin = resolveAllowedRequestOrigin(
      request.headers.origin,
      request.headers.host,
      this.options.trustedWebOrigins?.() ?? [],
    );
    if (!requestOrigin) {
      writeJson(response, 403, { error: "Origin is not allowed." });
      return;
    }

    const url = new URL(request.url ?? "/", "http://localhost");
    if (requestOrigin.corsOrigin) {
      applyCorsHeaders(response, requestOrigin.corsOrigin, request);
    }
    if (request.method === "OPTIONS") {
      this.handleCorsPreflight(request, response, url, requestOrigin);
      return;
    }
    if (request.method === "GET" && (url.pathname === REMOTE_ACCESS_HEALTH_PATH || url.pathname === REMOTE_ACCESS_LEGACY_HEALTH_PATH)) {
      this.writeHealth(response, startedAt);
      return;
    }

    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith(VISUAL_REPLY_FRAME_PATH)) {
      this.serveVisualReplyFrame(url.pathname.slice(VISUAL_REPLY_FRAME_PATH.length), response, request.method === "HEAD");
      return;
    }

    // MCP offers no server-sent stream, which Streamable HTTP clients learn from a 405 to GET.
    if (url.pathname === REMOTE_ACCESS_MCP_PATH && this.options.mcp && request.method !== "POST" && request.method !== "DELETE") {
      response.writeHead(405, { Allow: "POST, DELETE", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if ((request.method === "GET" || request.method === "HEAD") && !url.pathname.startsWith("/api/")) {
      if (await this.serveStaticAsset(
        url.pathname,
        response,
        request.method === "HEAD",
        request.headers["accept-encoding"],
        request.headers["if-none-match"],
      )) {
        return;
      }
      writeJson(response, 404, { error: "Web application asset not found." });
      return;
    }

    if (request.method === "POST" && url.pathname === REMOTE_ACCESS_PAIRING_PATH) {
      await this.handlePairingRequest(request, response, requestOrigin);
      return;
    }

    const session = this.options.auth.authenticate(getSessionToken(request, this.options.auth.sessionCookieName()), request.socket.remoteAddress ?? null, {
      clientOrigin: requestOrigin.clientOrigin,
    });
    if (!session) {
      writeJson(response, 401, { error: "Authentication required." });
      return;
    }
    await this.handleAuthenticatedRequest(request, response, url, requestOrigin, session, startedAt);
  }

  private handleCorsPreflight(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    requestOrigin: AllowedRequestOrigin,
  ): void {
    if (!requestOrigin.corsOrigin || !CORS_API_PATHS.has(url.pathname)) {
      writeJson(response, 404, { error: "Not found." });
      return;
    }
    const requestedMethod = firstHeaderValue(request.headers["access-control-request-method"])?.toUpperCase();
    const requestedHeaders = (firstHeaderValue(request.headers["access-control-request-headers"]) ?? "")
      .split(",")
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean);
    const allowedHeaders = new Set(["authorization", "content-type", "x-buildwarden-protocol-version"]);
    if (!requestedMethod || !["GET", "POST", "DELETE"].includes(requestedMethod) ||
        requestedHeaders.some((header) => !allowedHeaders.has(header))) {
      writeJson(response, 403, { error: "CORS preflight is not allowed." });
      return;
    }
    response.writeHead(204, {
      "Cache-Control": "no-store",
      "Content-Length": "0",
      "X-Content-Type-Options": "nosniff",
    });
    response.end();
  }

  private writeHealth(response: ServerResponse, startedAt: string): void {
    const health: RemoteAccessHealth = {
      status: "ok",
      app: "buildwarden",
      appVersion: this.options.appVersion,
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      scope: "loopback",
      authentication: "session",
      startedAt,
    };
    writeJson(response, 200, health);
  }

  private async handlePairingRequest(
    request: IncomingMessage,
    response: ServerResponse,
    requestOrigin: AllowedRequestOrigin,
  ): Promise<void> {
    const remoteAddress = request.socket.remoteAddress ?? "unknown";
    if (!this.consumePairingAttempt(remoteAddress)) {
      writeJson(response, 429, { error: "Too many pairing attempts. Try again shortly." }, { "Retry-After": "60" });
      return;
    }
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      writeJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    try {
      const payload = await readJsonBody(request);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        writeJson(response, 400, { error: "Invalid pairing request." });
        return;
      }
      const input = payload as Record<string, unknown>;
      if (typeof input.code !== "string" || (input.label != null && typeof input.label !== "string")) {
        writeJson(response, 400, { error: "Invalid pairing request." });
        return;
      }
      const authenticated = this.options.auth.exchangePairingCode(
        input.code,
        typeof input.label === "string" ? input.label : undefined,
        request.socket.remoteAddress ?? null,
        requestOrigin.clientOrigin,
      );
      if (!authenticated) {
        writeJson(response, 401, { error: "Pairing code is invalid or expired." });
        return;
      }
      // Replace only the authenticated session presented by this browser, after successful pairing.
      const previous = this.options.auth.authenticate(getSessionToken(request, this.options.auth.sessionCookieName()), remoteAddress, { clientOrigin: requestOrigin.clientOrigin });
      if (previous && previous.id !== authenticated.session.id) this.options.auth.revokeSession(previous.id, remoteAddress);
      if (requestOrigin.clientOrigin) {
        writeJson(response, 201, { session: authenticated.session, token: authenticated.token });
        return;
      }
      const secureCookie = request.headers.origin?.startsWith("https://") ?? false;
      writeJson(
        response,
        201,
        { session: authenticated.session },
        { "Set-Cookie": sessionCookie(this.options.auth.sessionCookieName(), authenticated.token, authenticated.session.expiresAt, secureCookie) },
      );
    } catch (error) {
      if (error instanceof RequestBodyError) {
        writeJson(response, error.statusCode, { error: error.message });
        return;
      }
      throw error;
    }
  }

  private async handleAuthenticatedRequest(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    requestOrigin: AllowedRequestOrigin,
    session: RemoteAccessSession,
    startedAt: string,
  ): Promise<void> {
    // An agent token reaches the MCP tools, and its own session; the app's RPC API stays out of
    // reach, whatever its scopes would allow there.
    if (session.audience === "mcp" && url.pathname !== REMOTE_ACCESS_MCP_PATH && url.pathname !== REMOTE_ACCESS_SESSION_PATH) {
      writeJson(response, 403, { error: "This agent token works only on the MCP endpoint." });
      return;
    }
    if (request.method === "GET" && url.pathname === REMOTE_ACCESS_SESSION_PATH) {
      writeJson(response, 200, { session });
      return;
    }
    if (request.method === "DELETE" && url.pathname === REMOTE_ACCESS_SESSION_PATH) {
      this.options.auth.revokeSession(session.id, request.socket.remoteAddress ?? null);
      writeJson(response, 200, { ok: true }, requestOrigin.clientOrigin ? {} : { "Set-Cookie": expiredSessionCookie(getSessionCredential(request, this.options.auth.sessionCookieName()).cookieName ?? this.options.auth.sessionCookieName()) });
      return;
    }
    if (request.method === "GET" && url.pathname === REMOTE_ACCESS_INFO_PATH) {
      const info = this.buildInfo(startedAt);
      const requestedVersion = requestedProtocolVersion(request, url);
      if (requestedVersion && requestedVersion !== String(REMOTE_ACCESS_PROTOCOL_VERSION)) {
        writeJson(response, 426, { error: "Unsupported protocol version.", info });
        return;
      }
      writeJson(response, 200, info);
      return;
    }
    if (request.method === "POST" && url.pathname === REMOTE_ACCESS_RPC_PATH) {
      await this.handleRpcRequest(request, response, session);
      return;
    }
    if (url.pathname === REMOTE_ACCESS_MCP_PATH && this.options.mcp) {
      await this.handleMcpRequest(request, response, session, this.options.mcp);
      return;
    }
    writeJson(response, 404, { error: "Not found." });
  }

  /** Streamable HTTP without a server stream: every request gets its answer as one JSON body. */
  private async handleMcpRequest(
    request: IncomingMessage,
    response: ServerResponse,
    session: RemoteAccessSession,
    mcp: NonNullable<RemoteAccessServerOptions["mcp"]>,
  ): Promise<void> {
    if (request.method === "DELETE") {
      writeJson(response, 200, { ok: true });
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST, DELETE", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      writeJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    let payload: unknown;
    try {
      payload = await readJsonBody(request, MAX_RPC_REQUEST_BODY_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyError) {
        writeJson(response, error.statusCode, { error: error.message });
        return;
      }
      throw error;
    }
    const context = { id: session.id, scopes: session.scopes };
    const messages = Array.isArray(payload) ? payload : [payload];
    const answers = (await Promise.all(messages.map((message) => mcp.handle(message, context))))
      .filter((answer): answer is Record<string, unknown> => answer !== null);
    if (answers.length === 0) {
      response.writeHead(202, { "Cache-Control": "no-store" });
      response.end();
      return;
    }
    writeJson(response, 200, Array.isArray(payload) ? answers : answers[0]);
  }

  private async handleRpcRequest(
    request: IncomingMessage,
    response: ServerResponse,
    session: RemoteAccessSession,
  ): Promise<void> {
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      writeJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    try {
      const payload = await readJsonBody(request, MAX_RPC_REQUEST_BODY_BYTES);
      writeJson(response, 200, await this.options.operations.dispatch(payload, session.scopes, session.id));
    } catch (error) {
      if (error instanceof RequestBodyError) {
        writeJson(response, error.statusCode, { error: error.message });
        return;
      }
      throw error;
    }
  }

  private consumePairingAttempt(remoteAddress: string): boolean {
    const now = Date.now();
    const recentAttempts = (this.pairingAttempts.get(remoteAddress) ?? []).filter(
      (attemptedAt) => now - attemptedAt < PAIRING_RATE_LIMIT_WINDOW_MS,
    );
    if (recentAttempts.length >= PAIRING_RATE_LIMIT_ATTEMPTS) {
      this.pairingAttempts.set(remoteAddress, recentAttempts);
      return false;
    }
    recentAttempts.push(now);
    this.pairingAttempts.set(remoteAddress, recentAttempts);
    return true;
  }

  /** A compressed copy made before, now marked as the most recently used. */
  private cachedStaticBody(cacheKey: string): Buffer | undefined {
    const cached = this.staticCompressionCache.get(cacheKey);
    if (cached) {
      this.staticCompressionCache.delete(cacheKey);
      this.staticCompressionCache.set(cacheKey, cached);
    }
    return cached;
  }

  private async compressedStaticBody(
    cacheKey: string,
    body: Buffer,
    encoding: HttpContentEncoding,
  ): Promise<Buffer | null> {
    const cached = this.cachedStaticBody(cacheKey);
    if (cached) return cached;
    const compressed = await compressBody(body, encoding);
    if (compressed.byteLength >= body.byteLength) return null;
    this.staticCompressionCache.set(cacheKey, compressed);
    this.staticCompressionCacheBytes += compressed.byteLength;
    while (this.staticCompressionCacheBytes > MAX_STATIC_COMPRESSION_CACHE_BYTES) {
      const oldestKey = this.staticCompressionCache.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const removed = this.staticCompressionCache.get(oldestKey);
      this.staticCompressionCache.delete(oldestKey);
      this.staticCompressionCacheBytes -= removed?.byteLength ?? 0;
    }
    return compressed;
  }

  /**
   * A visual reply page for a browser frame. The ticket in the path is the authorization, because
   * a frame request carries no bearer. The page runs in a sandbox with an opaque origin, so it can
   * neither use the session nor call this server, and only this app's own pages may frame it.
   */
  private serveVisualReplyFrame(ticket: string, response: ServerResponse, headOnly: boolean): void {
    const document = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket) ? this.options.resolveVisualReplyFrame?.(ticket) ?? null : null;
    if (!document) {
      writeJson(response, 404, { error: "This page is not available. Reopen the run to load it again." });
      return;
    }
    const ancestors = ["'self'", ...(this.options.trustedWebOrigins?.() ?? []).filter((origin) => /^https:\/\/[^\s;,'"]+$/.test(origin))];
    const body = Buffer.from(document, "utf8");
    const baseHeaders: Record<string, string> = {
      "Cache-Control": "no-store",
      "Content-Security-Policy": `sandbox allow-scripts; ${VISUAL_REPLY_CONTENT_SECURITY_POLICY}; frame-ancestors ${ancestors.join(" ")}`,
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    };
    const encoding = body.byteLength >= MIN_COMPRESSIBLE_RESPONSE_BYTES
      ? acceptedContentEncoding(response.req.headers["accept-encoding"])
      : null;
    if (!encoding) {
      response.writeHead(200, { ...baseHeaders, "Content-Length": String(body.byteLength) });
      response.end(headOnly ? undefined : body);
      return;
    }
    void compressBody(body, encoding).then((compressed) => {
      if (response.destroyed) return;
      const useCompressed = compressed.byteLength < body.byteLength;
      const payload = useCompressed ? compressed : body;
      response.writeHead(200, {
        ...baseHeaders,
        "Content-Length": String(payload.byteLength),
        "Vary": appendVaryHeader(response, "Accept-Encoding"),
        ...(useCompressed ? { "Content-Encoding": encoding } : {}),
      });
      response.end(headOnly ? undefined : payload);
    }).catch(() => {
      if (response.destroyed) return;
      response.writeHead(200, { ...baseHeaders, "Content-Length": String(body.byteLength) });
      response.end(headOnly ? undefined : body);
    });
  }

  private async serveStaticAsset(
    pathname: string,
    response: ServerResponse,
    headOnly: boolean,
    acceptEncoding: string | string[] | undefined,
    ifNoneMatch?: string,
  ): Promise<boolean> {
    if (!this.options.staticRoot) {
      return false;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const root = resolve(this.options.staticRoot);
    const candidate = resolve(root, relativePath);
    if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
      return false;
    }
    try {
      const fileStat = await stat(candidate);
      if (!fileStat.isFile()) {
        return false;
      }
      const extension = extname(candidate).toLowerCase();
      const hashed = isHashedStaticAsset(relativePath);
      // Unhashed files (the app shell, icons, manifest) are revalidated on every load; answer an
      // unchanged one with 304 instead of the file. Hashed files are cached for a year.
      const etag = hashed ? undefined : `W/"${fileStat.size.toString(36)}-${Math.floor(fileStat.mtimeMs).toString(36)}"`;
      const cacheControl = hashed ? "public, max-age=31536000, immutable" : "no-cache";
      if (etag && ifNoneMatch?.split(",").some((tag) => tag.trim() === etag)) {
        response.writeHead(304, { "Cache-Control": cacheControl, ETag: etag, "Vary": appendVaryHeader(response, "Accept-Encoding") });
        response.end();
        return true;
      }
      const requestedEncoding = fileStat.size >= MIN_COMPRESSIBLE_RESPONSE_BYTES && COMPRESSIBLE_STATIC_EXTENSIONS.has(extension)
        ? acceptedContentEncoding(acceptEncoding)
        : null;
      const cacheKey = `${candidate}:${String(fileStat.mtimeMs)}:${String(fileStat.size)}:${String(requestedEncoding)}`;
      // A compressed copy from an earlier request needs no disk read.
      const cachedBody = requestedEncoding ? this.cachedStaticBody(cacheKey) : undefined;
      const sourceBody = cachedBody ? null : await readFile(candidate);
      const compressedBody = cachedBody ?? (requestedEncoding && sourceBody
        ? await this.compressedStaticBody(cacheKey, sourceBody, requestedEncoding)
        : null);
      const responseBody = compressedBody ?? sourceBody!;
      writeStaticResponse(
        response,
        200,
        STATIC_CONTENT_TYPES[extension] ?? "application/octet-stream",
        responseBody.byteLength,
        headOnly ? undefined : responseBody,
        cacheControl,
        compressedBody ? requestedEncoding ?? undefined : undefined,
        etag,
        this.options.trustedProxyHosts?.() ?? [],
      );
      return true;
    } catch {
      return false;
    }
  }

  private handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    webSocketServer: WebSocketServer,
    startedAt: string,
  ): void {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== REMOTE_ACCESS_WEBSOCKET_PATH) {
      rejectUpgrade(socket, 404, "Not Found", "WebSocket endpoint not found.");
      return;
    }
    if (!isAllowedHostHeader(request.headers.host, this.info?.port, this.options.trustedProxyHosts?.() ?? [])) {
      rejectUpgrade(socket, 421, "Misdirected Request", "Loopback host required.");
      return;
    }
    const requestOrigin = resolveAllowedRequestOrigin(
      request.headers.origin,
      request.headers.host,
      this.options.trustedWebOrigins?.() ?? [],
    );
    if (!requestOrigin) {
      rejectUpgrade(socket, 403, "Forbidden", "Origin is not allowed.");
      return;
    }
    if (requestedProtocolVersion(request, url) !== String(REMOTE_ACCESS_PROTOCOL_VERSION)) {
      rejectUpgrade(socket, 426, "Upgrade Required", "A supported protocolVersion is required.");
      return;
    }
    const token = requestOrigin.clientOrigin ? null : getSessionToken(request, this.options.auth.sessionCookieName());
    const remoteAddress = request.socket.remoteAddress ?? null;
    if (!requestOrigin.clientOrigin) {
      const session = this.options.auth.authenticate(token, remoteAddress, { clientOrigin: null });
      if (!session) {
        rejectUpgrade(socket, 401, "Unauthorized", "Authentication required.");
        return;
      }
      if (!session.scopes.includes("state:read") || session.audience === "mcp") {
        rejectUpgrade(socket, 403, "Forbidden", "The session cannot read event streams.");
        return;
      }
    }
    const stepDeltas = url.searchParams.get(REMOTE_STREAM_ENCODING_PARAM) === REMOTE_STEP_DELTA_STREAM_ENCODING;
    webSocketServer.handleUpgrade(request, socket, head, (client) => {
      this.handleWebSocket(client, startedAt, token, remoteAddress, requestOrigin.clientOrigin, stepDeltas);
    });
  }

  private handleWebSocket(
    socket: WebSocket,
    startedAt: string,
    token: string | null,
    remoteAddress: string | null,
    clientOrigin: string | null,
    stepDeltas: boolean,
  ): void {
    const connection = { token, browserInputQueue: Promise.resolve() };
    // One encoder per connection and channel: its client decodes this socket's ordered messages.
    const stepEncoders = stepDeltas
      ? { run: new StreamedStepEventEncoder(), chat: new StreamedStepEventEncoder() }
      : null;
    const subscriptions = new Set<RemoteStreamEventType>();
    const browserRunIds = new Set<string>();
    const eventDispose = this.options.events?.subscribe((event) => {
      if (!connection.token || !subscriptions.has(event.event)) {
        return;
      }
      if (event.event === "browser") {
        const browserEvent = event.payload;
        if (!browserRunIds.has(browserEvent.runId)) return;
        if (browserEvent.type === "frame" && socket.bufferedAmount > MAX_WEBSOCKET_BACKPRESSURE_BYTES) return;
      }
      const session = this.options.auth.authenticate(connection.token, remoteAddress, {
        audit: false,
        touch: false,
        clientOrigin,
      });
      const terminalEvent = event.event === "terminal-data" || event.event === "terminal-exit";
      const browserEvent = event.event === "browser";
      if (!session?.scopes.includes("state:read") ||
        (terminalEvent && !session.scopes.includes("terminal:operate")) ||
        (browserEvent && !session.scopes.includes("browser:operate")) ||
        (isAdminStreamEvent(event.event) && !session.scopes.includes("admin"))) {
        socket.close(1008, "Session is no longer authorized");
        return;
      }
      const projectedEvent = projectRemoteStreamEvent(event);
      const message: RemoteWebSocketServerMessage = {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "event",
        sequence: ++this.sequence,
        event: projectedEvent.event,
        payload: projectedEvent.payload,
      };
      if (stepEncoders && (projectedEvent.event === "run" || projectedEvent.event === "chat")) {
        // Encode only what will be sent, so the encoder never records text the client did not receive.
        if (!validateServerMessage(message) || socket.readyState !== WebSocket.OPEN) {
          this.sendWebSocketMessage(socket, message);
          return;
        }
        const payload = projectedEvent.event === "run"
          ? stepEncoders.run.encode(projectedEvent.payload)
          : stepEncoders.chat.encode(projectedEvent.payload);
        this.sendWebSocketMessage(socket, { ...message, payload });
        return;
      }
      this.sendWebSocketMessage(socket, message);
    });
    const authenticationTimer = connection.token ? null : setTimeout(() => {
      socket.close(4008, "Authentication timeout");
    }, this.options.webSocketAuthenticationTimeoutMs ?? DEFAULT_WEBSOCKET_AUTHENTICATION_TIMEOUT_MS);
    socket.once("close", () => {
      if (authenticationTimer) clearTimeout(authenticationTimer);
      eventDispose?.();
      this.options.onBrowserSubscriptionChange?.([...browserRunIds], []);
    });
    socket.on("error", (error) => this.options.onServerError?.(error));
    socket.on("message", (data, isBinary) => {
      if (!connection.token) {
        this.handleWebSocketAuthentication(socket, data, isBinary, connection, remoteAddress, clientOrigin, () => {
          if (authenticationTimer) clearTimeout(authenticationTimer);
          this.sendWebSocketMessage(socket, {
            protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
            type: "hello",
            info: this.buildInfo(startedAt),
          });
        });
        return;
      }
      this.handleWebSocketMessage(
        socket,
        subscriptions,
        browserRunIds,
        (runId, input) => {
          const handler = this.options.onBrowserInput;
          if (!handler) return;
          connection.browserInputQueue = connection.browserInputQueue.then(async () => {
            try {
              await handler(runId, input);
            } catch {
              // CDP errors may echo input parameters. Never pass browser input
              // details into the host's general-purpose request logger.
              this.options.onServerError?.(new Error("Browser input dispatch failed."));
            }
          });
        },
        data,
        isBinary,
        connection.token,
        remoteAddress,
        clientOrigin,
      );
    });
    if (connection.token) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "hello",
        info: this.buildInfo(startedAt),
      });
    }
  }

  private handleWebSocketAuthentication(
    socket: WebSocket,
    data: RawData,
    isBinary: boolean,
    connection: { token: string | null },
    remoteAddress: string | null,
    clientOrigin: string | null,
    onAuthenticated: () => void,
  ): void {
    const payload = this.decodeWebSocketPayload(data, isBinary);
    if (!payload.ok) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: "invalid",
        code: "invalid-message",
        message: payload.message,
      });
      return;
    }
    const parsed = parseWebSocketClientMessage(payload.value);
    if (!parsed.ok || parsed.message.type !== "authenticate") {
      let requestId = "invalid";
      if (parsed.ok) requestId = parsed.message.requestId;
      else if (isRequestId(parsed.requestId)) requestId = parsed.requestId;
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId,
        code: parsed.ok ? "authentication-required" : parsed.code,
        message: parsed.ok ? "Authenticate before using the event stream." : parsed.message,
      });
      return;
    }
    const session = this.options.auth.authenticate(parsed.message.token, remoteAddress, { clientOrigin });
    // An agent token reaches only the MCP endpoint, not the app's event streams.
    if (!session?.scopes.includes("state:read") || session.audience === "mcp") {
      socket.close(1008, "Session is not authorized");
      return;
    }
    connection.token = parsed.message.token;
    this.sendWebSocketMessage(socket, {
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "authenticated",
      requestId: parsed.message.requestId,
      session,
    });
    onAuthenticated();
  }

  private decodeWebSocketPayload(
    data: RawData,
    isBinary: boolean,
  ): { ok: true; value: unknown } | { ok: false; message: string } {
    try {
      let buffer: Buffer;
      if (Array.isArray(data)) buffer = Buffer.concat(data);
      else if (Buffer.isBuffer(data)) buffer = data;
      else buffer = Buffer.from(new Uint8Array(data));
      if (isBinary || buffer.byteLength > MAX_WEBSOCKET_MESSAGE_BYTES) {
        throw new Error("Only bounded JSON text messages are accepted.");
      }
      return { ok: true, value: JSON.parse(buffer.toString("utf8")) as unknown };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "Invalid JSON message." };
    }
  }

  private handleWebSocketMessage(
    socket: WebSocket,
    subscriptions: Set<RemoteStreamEventType>,
    browserRunIds: Set<string>,
    enqueueBrowserInput: (runId: string, input: RunBrowserInput) => void,
    data: RawData,
    isBinary: boolean,
    token: string,
    remoteAddress: string | null,
    clientOrigin: string | null,
  ): void {
    const session = this.options.auth.authenticate(token, remoteAddress, { clientOrigin });
    if (!session?.scopes.includes("state:read") || session.audience === "mcp") {
      socket.close(1008, "Session is no longer authorized");
      return;
    }
    const payload = this.decodeWebSocketPayload(data, isBinary);
    if (!payload.ok) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: "invalid",
        code: "invalid-message",
        message: payload.message,
      });
      return;
    }

    const parsed = parseWebSocketClientMessage(payload.value);
    if (!parsed.ok) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: isRequestId(parsed.requestId) ? parsed.requestId : "invalid",
        code: parsed.code,
        message: parsed.message,
      });
      if (parsed.code === "protocol-mismatch") {
        socket.close(1002, "Protocol version mismatch");
      }
      return;
    }

    if (parsed.message.type === "authenticate") {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: parsed.message.requestId,
        code: "invalid-message",
        message: "The event stream is already authenticated.",
      });
      return;
    }

    if (parsed.message.type === "ping") {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "pong",
        requestId: parsed.message.requestId,
      });
      return;
    }

    if (parsed.message.type === "browser-input") {
      if (!session.scopes.includes("browser:operate") || !this.options.onBrowserInput) {
        this.sendWebSocketMessage(socket, {
          protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
          type: "error",
          requestId: parsed.message.requestId,
          code: "forbidden",
          message: "The session cannot control the run browser.",
        });
        return;
      }
      if (!browserRunIds.has(parsed.message.runId)) {
        this.sendWebSocketMessage(socket, {
          protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
          type: "error",
          requestId: parsed.message.requestId,
          code: "forbidden",
          message: "Subscribe to this run before sending browser input.",
        });
        return;
      }
      enqueueBrowserInput(parsed.message.runId, parsed.message.input);
      return;
    }

    if (parsed.message.events.some((event) =>
      (event === "terminal-data" || event === "terminal-exit") && !session.scopes.includes("terminal:operate"))) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: parsed.message.requestId,
        code: "forbidden",
        message: "The session cannot subscribe to terminal events.",
      });
      return;
    }
    if (parsed.message.events.includes("browser") && !session.scopes.includes("browser:operate")) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: parsed.message.requestId,
        code: "forbidden",
        message: "The session cannot subscribe to browser events.",
      });
      return;
    }
    if (parsed.message.events.some(isAdminStreamEvent) && !session.scopes.includes("admin")) {
      this.sendWebSocketMessage(socket, {
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "error",
        requestId: parsed.message.requestId,
        code: "forbidden",
        message: "The session cannot subscribe to provider CLI update events.",
      });
      return;
    }

    const nextBrowserRunIds = parsed.message.events.includes("browser") ? parsed.message.browserRunIds ?? [] : [];
    this.options.onBrowserSubscriptionChange?.([...browserRunIds], nextBrowserRunIds);
    browserRunIds.clear();
    nextBrowserRunIds.forEach((runId) => browserRunIds.add(runId));
    subscriptions.clear();
    parsed.message.events.forEach((event) => subscriptions.add(event));
    this.sendWebSocketMessage(socket, {
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "subscribed",
      requestId: parsed.message.requestId,
      events: [...subscriptions],
      ...(browserRunIds.size ? { browserRunIds: [...browserRunIds] } : {}),
    });
  }

  private sendWebSocketMessage(socket: WebSocket, message: RemoteWebSocketServerMessage): void {
    if (!validateServerMessage(message)) {
      this.options.onServerError?.(new Error("Refused to publish an invalid remote WebSocket message."));
      return;
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message), { compress: shouldCompressRemoteWebSocketMessage(message) });
    }
  }
}
