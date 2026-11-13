// Contract envelope → OpenAI-shaped HTTP error, so stock OpenAI clients show a readable message.
export interface OpenAIError {
  status: number;
  body: { error: { message: string; type: string; code: string } };
  headers: Record<string, string>;
}

export interface ContractDeny {
  ok: false;
  status: number;
  code: string;
  message?: string;
  reset_ms?: number | null;
}

const TYPE_BY_STATUS: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  413: "invalid_request_error",
  429: "rate_limit_error",
};

export function mapDeny(d: ContractDeny): OpenAIError {
  const headers: Record<string, string> = {};
  if (d.status === 429 && typeof d.reset_ms === "number") headers["retry-after"] = String(Math.ceil(d.reset_ms / 1000));
  return {
    status: d.status,
    body: { error: { message: d.message ?? d.code, type: TYPE_BY_STATUS[d.status] ?? "api_error", code: d.code } },
    headers,
  };
}

/** T3-level refusals arrive as `invoke` errors (HTTP status on the error). */
export function mapInvokeError(status: number | undefined, message: string): OpenAIError {
  if (status === 401)
    return { status: 401, body: { error: { message: "This seat key is not valid (revoked or deleted).", type: "authentication_error", code: "keypool_seat_key_invalid" } }, headers: {} };
  if (status === 402 || /credit|balance/i.test(message))
    return { status: 402, body: { error: { message: "This seat is out of T3 credits; ask the pool owner for a top-up.", type: "insufficient_quota", code: "keypool_out_of_credits" } }, headers: {} };
  if (/egress/i.test(message))
    return { status: 403, body: { error: { message: "The seat's delegation does not allow the upstream host.", type: "permission_error", code: "keypool_egress_denied" } }, headers: {} };
  return { status: 502, body: { error: { message: "Keypool could not reach its contract.", type: "api_error", code: "keypool_internal" } }, headers: {} };
}
