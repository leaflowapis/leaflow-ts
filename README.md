# Leaflow TypeScript SDK

TypeScript SDK for the Leaflow platform, generated from the [leaflowapis](https://github.com/leaflowapis/leaflowapis) contracts.

```sh
npm install @leaflow/sdk
```

## Service account authentication

`@leaflow/sdk/auth` implements RFC 7523 Ed25519 JWT-Bearer token exchange with in-memory caching and automatic refresh using the standard Web Crypto API (works in Node.js 20+, Cloudflare Workers, Deno, and Bun):

```ts
import { auth, iam } from "@leaflow/sdk";

// Loads from LEAFLOW_CREDENTIALS (file path, inline JSON, or Base64 JSON),
// LEAFLOW_CREDENTIALS_BASE64, or split LEAFLOW_SERVICE_ACCOUNT_* env vars.
const credentials = await auth.loadCredentialsFromEnv();
const authFetch = auth.createServiceAccountFetch(credentials);

const { data } = await iam.listMembers(undefined, authFetch);
```

Without a `sa.json` file (for example Base64 secret in Cloudflare Workers or an externally uploaded key):

```ts
const credentials = auth.parseCredentials(env.LEAFLOW_CREDENTIALS_BASE64);
// or from individual fields:
const uploaded = auth.credentialsFromParts({
  serviceAccountId: env.LEAFLOW_SERVICE_ACCOUNT_ID,
  keyId: env.LEAFLOW_SERVICE_ACCOUNT_KEY_ID,
  privateKey: env.LEAFLOW_SERVICE_ACCOUNT_PRIVATE_KEY,
});
```

Clients, models, and request validation schemas live under `src/<service>/<version>/generated`. Validate requests with the generated schemas before calling an operation.

## Generate and build

```sh
npm ci
git clone https://github.com/leaflowapis/leaflowapis.git leaflowapis
git -C leaflowapis checkout --detach "$(cat CONTRACTS_REF)"
npm run generate
npm run build
```

The contract version is recorded in `CONTRACTS_REF`. `CONTRACTS_DIR` may point to a clean checkout at that ref.

## Protocol messages

Protobuf messages from the contract are generated with protoc-gen-es under `src/proto`, preserving their
proto paths. Import them by path and encode or decode with `@bufbuild/protobuf`:

```ts
import { create, toBinary } from "@bufbuild/protobuf";
import { ClientMessageSchema } from "@leaflow/sdk/proto/leaflow/fleet/control/v1/control_pb";

const bytes = toBinary(ClientMessageSchema, create(ClientMessageSchema, {}));
```

`npm run generate` runs Orval and then `buf generate` on the same contract checkout.
