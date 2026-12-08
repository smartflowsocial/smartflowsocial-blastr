/**
 * Which Workers invocation statuses should page.
 *
 * Client disconnects and response-stream disconnects are the write-only
 * socket on `/` and `/ws` closing after one EVENT, or after 15 seconds idle.
 * Load sheds page only when they exceed 0.1% of requests in the window.
 * Any other status pages on the first request.
 */

export const SOCKET_CLOSE_STATUSES = [
  "success",
  "clientDisconnected",
  "responseStreamDisconnected",
  "canceled",
  "cancelled",
] as const;

export const FAILURE_STATUSES = [
  "scriptThrewException",
  "exception",
  "exceededCpu",
  "exceededMemory",
  "exceededResources",
  "internalError",
  "scriptNotFound",
  "daemonDown",
] as const;

export const LOAD_SHED_STATUS = "loadShed";

/** Page when load-shed requests are more than 1 per 1,000 requests. */
export const LOAD_SHED_MAX_NUMERATOR = 1;
export const LOAD_SHED_MAX_DENOMINATOR = 1000;

export const QUERIED_INVOCATION_STATUSES = [
  ...SOCKET_CLOSE_STATUSES,
  LOAD_SHED_STATUS,
  ...FAILURE_STATUSES,
] as const;

const socketCloseStatuses = new Set<string>(SOCKET_CLOSE_STATUSES);

export interface InvocationAlert {
  alert: boolean;
  reasons: readonly string[];
}

function requestCount(
  requestsByStatus: Readonly<Record<string, number>>,
  status: string,
): number {
  const value = requestsByStatus[status];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

export function evaluateInvocationStatuses(
  requestsByStatus: Readonly<Record<string, number>>,
): InvocationAlert {
  const reasons: string[] = [];
  let total = 0;

  for (const status of Object.keys(requestsByStatus)) {
    const count = requestCount(requestsByStatus, status);
    if (count === 0) continue;
    total += count;
    if (socketCloseStatuses.has(status) || status === LOAD_SHED_STATUS) {
      continue;
    }
    reasons.push(`${status}: ${String(count)}`);
  }

  const shed = requestCount(requestsByStatus, LOAD_SHED_STATUS);
  if (
    shed > 0 &&
    shed * LOAD_SHED_MAX_DENOMINATOR > total * LOAD_SHED_MAX_NUMERATOR
  ) {
    const percent = ((shed / total) * 100).toFixed(3);
    reasons.push(
      `loadShed: ${String(shed)} of ${String(total)} requests (${percent}%, limit 0.100%)`,
    );
  }

  return { alert: reasons.length > 0, reasons };
}
