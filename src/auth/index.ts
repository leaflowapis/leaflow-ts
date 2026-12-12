/**
 * RFC 7523 Ed25519 JWT-Bearer authentication for Leaflow project service accounts.
 *
 * Uses the standard Web Crypto API (`crypto.subtle`) so it works in Node.js 20+,
 * Cloudflare Workers, Deno, and Bun with zero third-party dependencies.
 */

export const DEFAULT_TOKEN_URI = "https://account.leaflow.cloud/api/v1/oauth/token";
export const GRANT_TYPE_JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

export const ENV_CREDENTIALS = "LEAFLOW_CREDENTIALS";
export const ENV_CREDENTIALS_BASE64 = "LEAFLOW_CREDENTIALS_BASE64";
export const ENV_SERVICE_ACCOUNT_ID = "LEAFLOW_SERVICE_ACCOUNT_ID";
export const ENV_SERVICE_ACCOUNT_KEY_ID = "LEAFLOW_SERVICE_ACCOUNT_KEY_ID";
export const ENV_SERVICE_ACCOUNT_PRIVATE_KEY = "LEAFLOW_SERVICE_ACCOUNT_PRIVATE_KEY";
export const ENV_TOKEN_URI = "LEAFLOW_TOKEN_URI";

const DEFAULT_ASSERTION_LIFETIME_SECONDS = 60;
const MAX_ASSERTION_LIFETIME_SECONDS = 300;
const DEFAULT_REFRESH_MARGIN_MS = 60_000;

export interface ServiceAccountCredentialsInput {
  type?: string;
  project_id?: string;
  service_account_id: string;
  name?: string;
  key_id: string;
  algorithm?: string;
  private_key: string;
  token_uri?: string;
}

export interface ServiceAccountCredentials {
  readonly type: "service_account";
  readonly project_id?: string;
  readonly service_account_id: string;
  readonly name?: string;
  readonly key_id: string;
  readonly algorithm: "EdDSA";
  readonly private_key: string;
  readonly token_uri: string;
}

export interface ExchangedToken {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly expiresAt: Date;
  readonly expiresIn: number;
}

export interface SignAssertionOptions {
  readonly tokenUri?: string;
  readonly now?: Date;
  readonly lifetimeSeconds?: number;
}

export interface ServiceAccountTokenProviderOptions {
  readonly tokenUri?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly refreshMarginMs?: number;
  readonly assertionLifetimeSeconds?: number;
  readonly now?: () => number;
}

export interface ServiceAccountTokenProvider {
  readonly credentials: ServiceAccountCredentials;
  getToken(): Promise<string>;
  getTokenDetail(): Promise<ExchangedToken>;
  invalidate(): void;
}

export interface ServiceAccountFetchOptions extends ServiceAccountTokenProviderOptions {
  readonly baseFetch?: typeof globalThis.fetch;
}

export type ServiceAccountAuthErrorCode =
  | "NO_CREDENTIALS"
  | "INVALID_CREDENTIALS"
  | "REJECTED"
  | "RATE_LIMITED"
  | "EXCHANGE_FAILED";

export class ServiceAccountAuthError extends Error {
  readonly code: ServiceAccountAuthErrorCode;
  readonly status?: number;

  constructor(
    code: ServiceAccountAuthErrorCode,
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ServiceAccountAuthError";
    this.code = code;
    this.status = options?.status;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64Any(raw: string): Uint8Array | null {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length === 0) return null;
  const standard = compact.replaceAll("-", "+").replaceAll("_", "/");
  const mod = standard.length % 4;
  if (mod === 1) return null;
  const padded = mod === 0 ? standard : standard + "=".repeat(4 - mod);
  try {
    const binary = globalThis.atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64JsonText(raw: string): string | null {
  const decoded = decodeBase64Any(raw);
  if (!decoded || decoded.length === 0) return null;
  const text = textDecoder
    .decode(decoded)
    .replace(/^\uFEFF/, "")
    .trim();
  if (!text.startsWith("{")) return null;
  return text;
}

function validateTokenUri(uri: string): void {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", `Invalid token_uri: ${uri}`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", `Invalid token_uri: ${uri}`);
  }
}

function extractPemBody(text: string): Uint8Array | null {
  const match = /-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/.exec(text);
  if (!match?.[1]) return null;
  return decodeBase64Any(match[1]);
}

function parsePrivateKeyDer(raw: string): Uint8Array {
  let trimmed = raw.trim();
  if (!trimmed) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Missing private_key");
  }

  // Single-line env vars often contain escaped `\n` sequences.
  if (trimmed.includes("\\n") && !trimmed.includes("\n")) {
    trimmed = trimmed.replaceAll("\\r\\n", "\n").replaceAll("\\n", "\n");
  }

  const pemDer = extractPemBody(trimmed);
  if (pemDer && pemDer.length > 0) {
    return pemDer;
  }

  const decoded = decodeBase64Any(trimmed);
  if (decoded && decoded.length > 0) {
    const nestedPem = extractPemBody(textDecoder.decode(decoded));
    return nestedPem && nestedPem.length > 0 ? nestedPem : decoded;
  }

  throw new ServiceAccountAuthError(
    "INVALID_CREDENTIALS",
    "private_key must be PKCS#8 PEM or Base64-encoded PEM/DER",
  );
}

function toCanonicalPem(der: Uint8Array): string {
  const b64 = bytesToBase64(der);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/**
 * Validates and normalizes service account credentials from an object, raw JSON
 * string, or Base64/Base64URL-encoded JSON string.
 */
export function parseCredentials(
  input: ServiceAccountCredentialsInput | string,
): ServiceAccountCredentials {
  let obj: unknown;
  if (typeof input === "string") {
    const trimmed = input.replace(/^\uFEFF/, "").trim();
    if (!trimmed) {
      throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Empty service account credentials");
    }
    const jsonText = trimmed.startsWith("{") ? trimmed : decodeBase64JsonText(trimmed);
    if (!jsonText) {
      throw new ServiceAccountAuthError(
        "INVALID_CREDENTIALS",
        "Expected JSON or Base64-encoded JSON service account credentials",
      );
    }
    try {
      obj = JSON.parse(jsonText);
    } catch (err) {
      throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Malformed credentials JSON", {
        cause: err,
      });
    }
  } else {
    obj = input;
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Credentials must be an object");
  }

  const rec = obj as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.trim() : "";
  if (type && type !== "service_account") {
    throw new ServiceAccountAuthError(
      "INVALID_CREDENTIALS",
      `Unsupported credential type "${type}"`,
    );
  }

  const algorithm = typeof rec.algorithm === "string" ? rec.algorithm.trim() : "";
  if (algorithm && algorithm !== "EdDSA") {
    throw new ServiceAccountAuthError(
      "INVALID_CREDENTIALS",
      `Unsupported algorithm "${algorithm}" (only EdDSA is supported)`,
    );
  }

  const serviceAccountId =
    typeof rec.service_account_id === "string" ? rec.service_account_id.trim() : "";
  if (!serviceAccountId) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Missing service_account_id");
  }

  const keyId = typeof rec.key_id === "string" ? rec.key_id.trim() : "";
  if (!keyId) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Missing key_id");
  }

  const rawPrivateKey = typeof rec.private_key === "string" ? rec.private_key : "";
  const der = parsePrivateKeyDer(rawPrivateKey);
  const canonicalPem = toCanonicalPem(der);

  const tokenUri =
    typeof rec.token_uri === "string" && rec.token_uri.trim()
      ? rec.token_uri.trim()
      : DEFAULT_TOKEN_URI;
  validateTokenUri(tokenUri);

  const projectId =
    typeof rec.project_id === "string" && rec.project_id.trim() ? rec.project_id.trim() : undefined;
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;

  return {
    type: "service_account",
    ...(projectId ? { project_id: projectId } : {}),
    service_account_id: serviceAccountId,
    ...(name ? { name } : {}),
    key_id: keyId,
    algorithm: "EdDSA",
    private_key: canonicalPem,
    token_uri: tokenUri,
  };
}

/**
 * Builds credentials from individual fields without requiring a JSON file
 * (useful for user-uploaded Ed25519 keys or per-field secret managers).
 */
export function credentialsFromParts(parts: {
  serviceAccountId: string;
  keyId: string;
  privateKey: string;
  tokenUri?: string;
  projectId?: string;
  name?: string;
}): ServiceAccountCredentials {
  return parseCredentials({
    service_account_id: parts.serviceAccountId,
    key_id: parts.keyId,
    private_key: parts.privateKey,
    token_uri: parts.tokenUri,
    project_id: parts.projectId,
    name: parts.name,
  });
}

/**
 * Loads service account credentials from a local JSON (or Base64 JSON) file.
 * Uses a dynamic `node:fs/promises` import so Edge runtimes can bundle this module cleanly.
 */
export async function loadCredentialsFile(filePath: string): Promise<ServiceAccountCredentials> {
  try {
    const fsSpecifier = "node:fs/promises";
    const fs = (await import(/* @vite-ignore */ fsSpecifier)) as {
      readFile: (path: string, encoding: "utf8") => Promise<string>;
    };
    const content = await fs.readFile(filePath, "utf8");
    return parseCredentials(content);
  } catch (err) {
    if (err instanceof ServiceAccountAuthError) {
      throw err;
    }
    throw new ServiceAccountAuthError(
      "INVALID_CREDENTIALS",
      `Failed to read credentials file ${filePath}`,
      { cause: err },
    );
  }
}

/**
 * Loads service account credentials from environment variables (`process.env` by
 * default, or a custom env object such as Cloudflare Workers `env`).
 *
 * Resolution order:
 *  1. `LEAFLOW_CREDENTIALS` (inline JSON, Base64/Base64URL JSON, or file path)
 *  2. `LEAFLOW_CREDENTIALS_BASE64` (Base64/Base64URL JSON)
 *  3. `LEAFLOW_SERVICE_ACCOUNT_ID` + `LEAFLOW_SERVICE_ACCOUNT_KEY_ID` + `LEAFLOW_SERVICE_ACCOUNT_PRIVATE_KEY`
 *
 * `LEAFLOW_TOKEN_URI` overrides `token_uri` when present.
 */
export async function loadCredentialsFromEnv(
  env?: Record<string, string | undefined>,
): Promise<ServiceAccountCredentials> {
  const source =
    env ??
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ??
    {};

  const credsVal = source[ENV_CREDENTIALS]?.trim();
  const b64Val = source[ENV_CREDENTIALS_BASE64]?.trim();
  const saId = source[ENV_SERVICE_ACCOUNT_ID]?.trim();
  const keyId = source[ENV_SERVICE_ACCOUNT_KEY_ID]?.trim();
  const privKey = source[ENV_SERVICE_ACCOUNT_PRIVATE_KEY]?.trim();
  const tokenUriOverride = source[ENV_TOKEN_URI]?.trim();

  let creds: ServiceAccountCredentials;
  if (credsVal) {
    if (credsVal.startsWith("{")) {
      creds = parseCredentials(credsVal);
    } else if (decodeBase64JsonText(credsVal)) {
      creds = parseCredentials(credsVal);
    } else {
      creds = await loadCredentialsFile(credsVal);
    }
  } else if (b64Val) {
    const jsonText = decodeBase64JsonText(b64Val);
    if (!jsonText) {
      throw new ServiceAccountAuthError(
        "INVALID_CREDENTIALS",
        `${ENV_CREDENTIALS_BASE64} is not valid Base64-encoded JSON`,
      );
    }
    creds = parseCredentials(jsonText);
  } else if (saId || keyId || privKey) {
    creds = parseCredentials({
      service_account_id: saId ?? "",
      key_id: keyId ?? "",
      private_key: privKey ?? "",
      token_uri: tokenUriOverride,
    });
  } else {
    throw new ServiceAccountAuthError(
      "NO_CREDENTIALS",
      `No service account credentials found in environment (${ENV_CREDENTIALS}, ${ENV_CREDENTIALS_BASE64}, or ${ENV_SERVICE_ACCOUNT_ID})`,
    );
  }

  if (tokenUriOverride) {
    validateTokenUri(tokenUriOverride);
    return { ...creds, token_uri: tokenUriOverride };
  }

  return creds;
}

async function importEd25519Key(privateKeyPem: string): Promise<CryptoKey> {
  const der = parsePrivateKeyDer(privateKeyPem);
  const keyBuffer = new Uint8Array(der.byteLength);
  keyBuffer.set(der);
  try {
    return await globalThis.crypto.subtle.importKey(
      "pkcs8",
      keyBuffer,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } catch (err) {
    throw new ServiceAccountAuthError("INVALID_CREDENTIALS", "Invalid PKCS#8 Ed25519 private_key", {
      cause: err,
    });
  }
}

async function signAssertionWithCryptoKey(
  creds: ServiceAccountCredentials,
  cryptoKey: CryptoKey,
  options?: SignAssertionOptions,
): Promise<string> {
  const tokenUri = options?.tokenUri?.trim() || creds.token_uri || DEFAULT_TOKEN_URI;
  validateTokenUri(tokenUri);

  const lifetime =
    options?.lifetimeSeconds &&
    options.lifetimeSeconds > 0 &&
    options.lifetimeSeconds <= MAX_ASSERTION_LIFETIME_SECONDS
      ? Math.floor(options.lifetimeSeconds)
      : DEFAULT_ASSERTION_LIFETIME_SECONDS;

  const iat = Math.floor((options?.now ?? new Date()).getTime() / 1000);
  const header = bytesToBase64Url(
    textEncoder.encode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: creds.key_id })),
  );
  const payload = bytesToBase64Url(
    textEncoder.encode(
      JSON.stringify({
        iss: creds.service_account_id,
        sub: creds.service_account_id,
        aud: tokenUri,
        iat,
        exp: iat + lifetime,
      }),
    ),
  );

  const signingInput = `${header}.${payload}`;
  const signature = await globalThis.crypto.subtle.sign(
    "Ed25519",
    cryptoKey,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

/**
 * Signs a compact RFC 7523 EdDSA JWT bearer assertion for the given credentials.
 */
export async function signServiceAccountAssertion(
  input: ServiceAccountCredentialsInput | string,
  options?: SignAssertionOptions,
): Promise<string> {
  const creds = parseCredentials(input);
  const key = await importEd25519Key(creds.private_key);
  return signAssertionWithCryptoKey(creds, key, options);
}

/**
 * Creates a concurrency-safe, caching Bearer token provider for a Leaflow
 * service account. Concurrent callers share one in-flight token exchange.
 */
export function createServiceAccountTokenProvider(
  input: ServiceAccountCredentialsInput | string,
  options?: ServiceAccountTokenProviderOptions,
): ServiceAccountTokenProvider {
  const creds = parseCredentials(input);
  const tokenUri = options?.tokenUri?.trim() || creds.token_uri;
  validateTokenUri(tokenUri);

  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const refreshMarginMs = options?.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
  const assertionLifetimeSeconds =
    options?.assertionLifetimeSeconds ?? DEFAULT_ASSERTION_LIFETIME_SECONDS;
  const now = options?.now ?? (() => Date.now());

  let keyPromise: Promise<CryptoKey> | null = null;
  let cached: ExchangedToken | null = null;
  let inFlight: Promise<ExchangedToken> | null = null;

  const getKey = (): Promise<CryptoKey> => {
    keyPromise ??= importEd25519Key(creds.private_key);
    return keyPromise;
  };

  const isUsable = (tok: ExchangedToken | null): tok is ExchangedToken => {
    if (!tok || !tok.accessToken) return false;
    return now() + refreshMarginMs < tok.expiresAt.getTime();
  };

  const exchange = async (): Promise<ExchangedToken> => {
    const key = await getKey();
    const assertion = await signAssertionWithCryptoKey(creds, key, {
      tokenUri,
      now: new Date(now()),
      lifetimeSeconds: assertionLifetimeSeconds,
    });

    let res: Response;
    try {
      res = await fetchImpl(tokenUri, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: GRANT_TYPE_JWT_BEARER,
          assertion,
        }),
      });
    } catch (err) {
      throw new ServiceAccountAuthError(
        "EXCHANGE_FAILED",
        "Service account token exchange failed",
        {
          cause: err,
        },
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 401) {
        throw new ServiceAccountAuthError(
          "REJECTED",
          "Service account credentials were rejected by IAM",
          { status: 401 },
        );
      }
      if (res.status === 429) {
        throw new ServiceAccountAuthError(
          "RATE_LIMITED",
          "Service account token exchange rate limit exceeded",
          { status: 429 },
        );
      }
      throw new ServiceAccountAuthError(
        "EXCHANGE_FAILED",
        `Service account token exchange failed (${res.status}): ${text.trim()}`.trim(),
        { status: res.status },
      );
    }

    let body: {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
      expires_at?: string;
    };
    try {
      body = (await res.json()) as typeof body;
    } catch (err) {
      throw new ServiceAccountAuthError(
        "EXCHANGE_FAILED",
        "Malformed JSON response from token endpoint",
        { cause: err },
      );
    }

    if (!body.access_token) {
      throw new ServiceAccountAuthError(
        "EXCHANGE_FAILED",
        "Token endpoint returned an empty access_token",
      );
    }

    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 0;
    const parsedExpiresAt = body.expires_at ? new Date(body.expires_at) : null;
    const expiresAt =
      parsedExpiresAt && !Number.isNaN(parsedExpiresAt.getTime())
        ? parsedExpiresAt
        : new Date(now() + Math.max(expiresIn, 60) * 1000);

    return {
      accessToken: body.access_token,
      tokenType: body.token_type || "Bearer",
      expiresAt,
      expiresIn,
    };
  };

  const getTokenDetail = async (): Promise<ExchangedToken> => {
    if (isUsable(cached)) {
      return cached;
    }
    if (!inFlight) {
      inFlight = exchange()
        .then((tok) => {
          cached = tok;
          return tok;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  return {
    credentials: creds,
    getTokenDetail,
    async getToken(): Promise<string> {
      const detail = await getTokenDetail();
      return detail.accessToken;
    },
    invalidate(): void {
      cached = null;
    },
  };
}

function isServiceAccountTokenProvider(value: unknown): value is ServiceAccountTokenProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    "getToken" in value &&
    typeof (value as ServiceAccountTokenProvider).getToken === "function" &&
    "invalidate" in value &&
    typeof (value as ServiceAccountTokenProvider).invalidate === "function"
  );
}

function isReadableStreamBody(body: BodyInit | null | undefined): boolean {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

/**
 * Returns a standard `fetch` function that attaches `Authorization: Bearer <token>`
 * and retries once on `401` after invalidating the cached token.
 *
 * Pass the returned function directly as the `fetchFn` argument of any generated
 * `@leaflow/sdk` operation, e.g. `iam.listMembers(undefined, authFetch)`.
 */
export function createServiceAccountFetch(
  source: ServiceAccountTokenProvider | ServiceAccountCredentialsInput | string,
  options?: ServiceAccountFetchOptions,
): typeof globalThis.fetch {
  const provider = isServiceAccountTokenProvider(source)
    ? source
    : createServiceAccountTokenProvider(source, options);
  const baseFetch = options?.baseFetch ?? options?.fetch ?? globalThis.fetch;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const canRetry =
      !(typeof Request !== "undefined" && input instanceof Request && input.body !== null) &&
      !isReadableStreamBody(init?.body);

    const run = async (token: string): Promise<Response> => {
      const headers = new Headers(
        typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
      );
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      headers.set("Authorization", `Bearer ${token}`);
      return baseFetch(input, { ...init, headers });
    };

    const token = await provider.getToken();
    const first = await run(token);
    if (first.status !== 401 || !canRetry) {
      return first;
    }

    await first.body?.cancel().catch(() => undefined);
    provider.invalidate();
    const refreshed = await provider.getToken();
    return run(refreshed);
  };
}
