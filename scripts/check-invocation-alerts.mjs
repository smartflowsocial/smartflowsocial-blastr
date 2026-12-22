/**
 * Page when production invocations in the last hour include a real failure,
 * or when load sheds exceed 0.1% of requests.
 *
 * Socket closes (clientDisconnected, responseStreamDisconnected) are printed
 * and do not fail the check. Credentials come from CLOUDFLARE_API_TOKEN and
 * CLOUDFLARE_ACCOUNT_ID, or from the local Wrangler login when those are unset.
 * The token value is never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { env, exit } from "node:process";

import {
  LOAD_SHED_STATUS,
  QUERIED_INVOCATION_STATUSES,
  evaluateInvocationStatuses,
} from "../src/observability/invocation-alerts.ts";

const DEFAULT_SCRIPT_NAME = "smartflowsocial-blastr";
const WINDOW_MS = 60 * 60 * 1000;
const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const ACCOUNTS_URL =
  "https://api.cloudflare.com/client/v4/accounts?per_page=50";

function failConfig(message) {
  console.error(message);
  exit(2);
}

function readWranglerOauthToken() {
  const configFile = join(".wrangler", "config", "default.toml");
  const candidates = [
    join(homedir(), "Library", "Preferences", configFile),
    join(homedir(), ".config", configFile),
    join(homedir(), configFile),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const match = readFileSync(path, "utf8").match(/^oauth_token = "([^"]+)"/m);
    if (match?.[1]) return match[1];
  }
  return "";
}

function credentials() {
  const envToken = env["CLOUDFLARE_API_TOKEN"]?.trim() ?? "";
  const token = envToken.length > 0 ? envToken : readWranglerOauthToken();
  const accountId = env["CLOUDFLARE_ACCOUNT_ID"]?.trim() ?? "";
  if (!token) {
    failConfig(
      "Invocation alert check failed before querying analytics. Set CLOUDFLARE_API_TOKEN or run wrangler login. No token value was printed.",
    );
  }
  return { token, accountId };
}

function scriptName() {
  const envName = env["BLASTR_WORKER_NAME"]?.trim() ?? "";
  const name = envName.length > 0 ? envName : DEFAULT_SCRIPT_NAME;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    failConfig(
      "BLASTR_WORKER_NAME must contain only letters, numbers, hyphens, and underscores.",
    );
  }
  return name;
}

async function cloudflareJson(token, url, init) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = await response.json();
  if (!response.ok) {
    const codes = Array.isArray(body?.errors)
      ? body.errors.map((error) => error?.code).filter(Number.isInteger)
      : [];
    const evidence =
      codes.length > 0 ? `, Cloudflare codes ${codes.join(", ")}` : "";
    failConfig(
      `Invocation alert check could not call the Cloudflare API (HTTP ${String(response.status)}${evidence}). Check Account Analytics Read and token validity.`,
    );
  }
  return body;
}

async function resolveAccountId(token, explicit) {
  if (explicit) return explicit;
  const body = await cloudflareJson(token, ACCOUNTS_URL);
  const result = Array.isArray(body?.result) ? body.result : [];
  const ids = result
    .map((account) => account?.id)
    .filter((id) => typeof id === "string" && id.length > 0);
  if (ids.length !== 1) {
    failConfig(
      `Set CLOUDFLARE_ACCOUNT_ID. This token can see ${String(ids.length)} accounts.`,
    );
  }
  return ids[0];
}

async function requestsForStatus(token, accountId, name, status, from, to) {
  const query = `query ($account: String!, $script: String!, $status: String!, $from: String!, $to: String!) {
    viewer {
      accounts(filter: { accountTag: $account }) {
        workersInvocationsAdaptive(
          limit: 10000
          filter: {
            scriptName: $script
            datetime_geq: $from
            datetime_leq: $to
            status: $status
          }
        ) {
          sum { requests }
        }
      }
    }
  }`;
  const body = await cloudflareJson(token, GRAPHQL_URL, {
    method: "POST",
    body: JSON.stringify({
      query,
      variables: { account: accountId, script: name, status, from, to },
    }),
  });
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const errorMessage = errors[0]?.message;
  if (errorMessage) {
    failConfig(
      `Invocation alert check rejected the analytics query for status ${status}. ${errorMessage}`,
    );
  }
  const rows =
    body?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
  if (!Array.isArray(rows)) return 0;
  if (rows.length >= 10_000) {
    failConfig(
      `Invocation alert check stopped because the ${status} sample hit the query limit. The hour was not judged.`,
    );
  }
  let requests = 0;
  for (const row of rows) {
    requests += row?.sum?.requests ?? 0;
  }
  return requests;
}

async function main() {
  const { token, accountId: explicitAccount } = credentials();
  const name = scriptName();
  const accountId = await resolveAccountId(token, explicitAccount);
  const to = new Date();
  const from = new Date(to.getTime() - WINDOW_MS);
  const fromIso = from.toISOString();
  const toIso = to.toISOString();

  const requestsByStatus = {};
  for (const status of QUERIED_INVOCATION_STATUSES) {
    requestsByStatus[status] = await requestsForStatus(
      token,
      accountId,
      name,
      status,
      fromIso,
      toIso,
    );
  }

  const verdict = evaluateInvocationStatuses(requestsByStatus);
  console.info(
    `${name} ${fromIso} to ${toIso} (${String(WINDOW_MS / 60_000)} minutes)`,
  );
  for (const status of QUERIED_INVOCATION_STATUSES) {
    const count = requestsByStatus[status] ?? 0;
    if (count === 0 && status !== LOAD_SHED_STATUS && status !== "success") {
      continue;
    }
    console.info(`${status}: ${String(count)}`);
  }

  if (!verdict.alert) {
    console.info(
      "No page. Socket closes are expected. Load sheds are at or under 0.1% of requests.",
    );
    return;
  }

  console.error("Page:");
  for (const reason of verdict.reasons) {
    console.error(`- ${reason}`);
  }
  exit(1);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Invocation alert check failed. ${message}`);
  exit(2);
}
