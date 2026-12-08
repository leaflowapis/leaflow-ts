import type {
  Error as ApiErrorEnvelope,
  ErrorStatus as ApiErrorStatus,
  ErrorStatusMetadata as ApiErrorMetadata,
  FieldViolation as ApiFieldViolation,
} from "./type/error/v1/generated/models.js";

export type { ApiErrorEnvelope, ApiErrorMetadata, ApiErrorStatus, ApiFieldViolation };

export interface OperationResponseLike {
  readonly status: number;
  readonly data: unknown;
}

export function isApiErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return false;
  }
  const inner = (value as { error: unknown }).error;
  if (typeof inner !== "object" || inner === null) {
    return false;
  }
  const status = inner as Record<string, unknown>;
  return (
    typeof status.code === "number" &&
    typeof status.status === "string" &&
    typeof status.message === "string"
  );
}

export function isErrorResponse(response: OperationResponseLike): boolean {
  return response.status < 200 || response.status >= 300;
}

export function extractApiError(value: unknown): ApiErrorStatus | undefined {
  if (isApiErrorEnvelope(value)) {
    return value.error;
  }
  if (typeof value === "object" && value !== null && "data" in value) {
    const data = (value as { data: unknown }).data;
    if (isApiErrorEnvelope(data)) {
      return data.error;
    }
  }
  return undefined;
}
