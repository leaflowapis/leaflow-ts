export { ResponseDecodeError } from "./response.js";
export {
  extractApiError,
  isApiErrorEnvelope,
  isErrorResponse,
  type ApiErrorEnvelope,
  type ApiErrorMetadata,
  type ApiErrorStatus,
  type ApiFieldViolation,
  type OperationResponseLike,
} from "./error.js";
export * as account from "./account/v1/index.js";
export * as assistant from "./assistant/v1/index.js";
export * as auth from "./auth/index.js";
export * as billing from "./billing/v1/index.js";
export * as canopy from "./canopy/v1/index.js";
export * as compute from "./compute/v2/index.js";
export * as dns from "./dns/v1/index.js";
export * as eventbus from "./eventbus/v1/index.js";
export * as iam from "./iam/v1/index.js";
export * as mail from "./mail/v1/index.js";
export * as mailWebmail from "./mail/webmail/v1/index.js";
export * as membership from "./membership/v1/index.js";
export * as monitoring from "./monitoring/v1/index.js";
export * as notification from "./notification/v1/index.js";
export * as okdata from "./okdata/v1/index.js";
export * as support from "./support/v1/index.js";
export * as type from "./type/index.js";
export * as swasLegacy from "./swas-legacy/v1/index.js";
export * as swas from "./swas/v1/index.js";
export * as fleet from "./fleet/v1/index.js";
export * as vault from "./vault/v1/index.js";
export * as run from "./run/v1/index.js";
