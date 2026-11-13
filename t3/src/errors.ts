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
export function mapInvokeError(status: number | undefined, message: string, timedOut = false): OpenAIError {
  const err = (status: number, type: string, code: string, message: string): OpenAIError => ({ status, body: { error: { message, type, code } }, headers: {} });
  if (timedOut || status === 504) return err(504, "api_error", "keypool_timeout", "The upstream did not answer within the 30 s limit (non-streaming).");
  if (status === 401) return err(401, "authentication_error", "keypool_seat_key_invalid", "This seat key is not valid (revoked or deleted).");
  if (status === 402 || /\b(insufficient|out of)\b.*\b(credit|balance)s?\b/i.test(message))
    return err(402, "insufficient_quota", "keypool_out_of_credits", "This seat is out of T3 credits; ask the pool owner for a top-up.");
  if (/\begress[_ ]denied\b/i.test(message)) return err(403, "permission_error", "keypool_egress_denied", "The seat's delegation does not allow the upstream host.");
  return err(502, "api_error", "keypool_internal", "Keypool could not reach its contract.");
}
