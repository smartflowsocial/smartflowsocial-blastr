import { execFileSync } from "node:child_process";
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isNewer, productionVersion } from "./resolve-published-release.mjs";

const {
  CLOUDFLARE_API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID,
  WORKER_NAME,
  RELEASE_SHA,
  RELEASE_TAG,
} = process.env;
const fullSha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const annotation = `release ${RELEASE_TAG} ${RELEASE_SHA}`;

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

async function workerApi(path) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${WORKER_NAME}`;
  const response = await fetch(base + path, {
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const codes = Array.isArray(data?.errors)
      ? data.errors.map((error) => error?.code).filter(Number.isInteger)
      : [];
    const detail = codes.length > 0 ? ` (codes ${codes.join(", ")})` : "";
    throw new Error(
      `Cloudflare API returned HTTP ${response.status} for ${path}${detail}`,
    );
  }
  requireEvidence(data?.success, `Cloudflare could not confirm ${path}`);
  return data.result;
}

async function activeDeployment() {
  const { deployments } = await workerApi("/deployments");
  const deployment = deployments[0];
  const version = deployment?.versions[0];
  requireEvidence(
    uuid.test(deployment?.id) &&
      deployment.versions.length === 1 &&
      version?.percentage === 100 &&
      uuid.test(version.version_id),
    "Expected one active Worker version",
  );
  const details = await workerApi(`/versions/${version.version_id}`);
  return {
    deployment: deployment.id,
    id: version.version_id,
    tag: details.annotations?.["workers/tag"],
    message: details.annotations?.["workers/message"],
    bindings: details.resources?.bindings,
  };
}

function uploadWithExistingBindings(activeBindings) {
  const requireCandidate = createRequire(`${process.cwd()}/package.json`);
  const { experimental_readRawConfig } = requireCandidate("wrangler");
  const { rawConfig } = experimental_readRawConfig(
    { config: "wrangler.toml" },
    { useRedirectIfAvailable: false },
  );
  requireEvidence(
    rawConfig.name === WORKER_NAME,
    "Release targets a different Worker",
  );

  // The Worker-scoped token can read live bindings. Pin those IDs in a
  // temporary config so Wrangler never needs to look up or provision D1/KV.
  const resourceBindings = [
    [
      rawConfig.kv_namespaces,
      "kv_namespace",
      "namespace_id",
      "id",
      /^[a-f0-9]{32}$/,
    ],
    [rawConfig.d1_databases, "d1", "id", "database_id", uuid],
  ];
  for (const [
    declared,
    type,
    liveKey,
    configKey,
    validId,
  ] of resourceBindings) {
    for (const binding of declared ?? []) {
      const live = activeBindings?.find(({ name }) => name === binding.binding);
      const id = live?.[liveKey];
      requireEvidence(
        live?.type === type &&
          validId.test(id) &&
          (binding[configKey] === undefined || binding[configKey] === id),
        `Existing production binding does not match release configuration: ${binding.binding}`,
      );
      binding[configKey] = id;
    }
  }

  // Wrangler otherwise lists account queues before uploading. Send the live
  // producer as upload metadata and leave the deployed consumer untouched.
  const queueBindings = (rawConfig.queues?.producers ?? []).map(
    ({ binding, queue, delivery_delay }) => {
      const live = activeBindings?.find(({ name }) => name === binding);
      requireEvidence(
        live?.type === "queue" && live.queue_name === queue,
        `Existing production queue does not match release configuration: ${binding}`,
      );
      return {
        name: binding,
        type: "queue",
        queue_name: live.queue_name,
        delivery_delay,
      };
    },
  );
  if (queueBindings.length) {
    rawConfig.unsafe ??= {};
    rawConfig.unsafe.bindings = [
      ...(rawConfig.unsafe.bindings ?? []),
      ...queueBindings,
    ];
  }
  delete rawConfig.queues;

  const config = ".wrangler-release.json";
  writeFileSync(config, JSON.stringify(rawConfig), { flag: "wx", mode: 0o600 });
  try {
    execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "versions",
        "upload",
        "--config",
        config,
        "--env=",
        "--no-x-provision",
        "--keep-vars",
        "--tag",
        RELEASE_SHA.slice(0, 16),
        "--message",
        annotation,
      ],
      { stdio: "inherit" },
    );
  } finally {
    unlinkSync(config);
  }
}

function verifyBindings(activeBindings, uploadedBindings) {
  const resourceKeys = {
    d1: "id",
    kv_namespace: "namespace_id",
    queue: "queue_name",
    secret_text: "name",
  };
  for (const live of activeBindings ?? []) {
    const key = resourceKeys[live.type];
    if (!key) continue;
    const uploaded = uploadedBindings?.find(({ name }) => name === live.name);
    requireEvidence(
      uploaded?.type === live.type && live[key] && uploaded[key] === live[key],
      `Uploaded version does not preserve production binding: ${live.name}`,
    );
  }
}

function requireForward(active) {
  const current = /^release (v\S+) ([a-f0-9]{40})$/.exec(active.message ?? "");
  let liveSha;
  if (current) {
    const version = (tag_name) =>
      productionVersion(
        {
          tag_name,
          draft: false,
          published_at: true,
          immutable: true,
          prerelease: tag_name.includes("-rc."),
        },
        true,
      );
    const previous = version(current[1]);
    const next = version(RELEASE_TAG);
    requireEvidence(
      previous && next && isNewer(next, previous),
      "The release must advance the live version",
    );
    liveSha = current[2];
  } else if (
    active.id === process.env.BASELINE_WORKER_VERSION &&
    fullSha.test(process.env.BASELINE_SHA)
  ) {
    liveSha = process.env.BASELINE_SHA;
  } else if (
    process.env.ALLOW_LEGACY_SHA_TAG === "true" &&
    /^[a-f0-9]{16}$/.test(active.tag)
  ) {
    liveSha = execFileSync(
      "git",
      ["rev-parse", "--verify", `${active.tag}^{commit}`],
      { encoding: "utf8" },
    ).trim();
  }
  requireEvidence(
    fullSha.test(liveSha),
    "Unknown live Worker lineage; reconcile the active version before retrying",
  );
  execFileSync("git", ["merge-base", "--is-ancestor", liveSha, RELEASE_SHA], {
    stdio: "ignore",
  });
}

async function run() {
  requireEvidence(
    CLOUDFLARE_API_TOKEN &&
      /^[a-f0-9]{32}$/.test(CLOUDFLARE_ACCOUNT_ID) &&
      /^[a-z0-9-]+$/.test(WORKER_NAME),
    "Expected Cloudflare production credentials and Worker name",
  );
  requireEvidence(
    fullSha.test(RELEASE_SHA) && /^v[0-9.]+(?:-rc\.[0-9]+)?$/.test(RELEASE_TAG),
    "Expected validated release identity",
  );
  requireEvidence(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() ===
      RELEASE_SHA,
    "Checkout differs from published release",
  );

  let active = await activeDeployment();
  const isActive =
    active.message === annotation && active.tag === RELEASE_SHA.slice(0, 16);
  if (!isActive) {
    requireForward(active);
  }
  if (process.argv.includes("--plan")) {
    appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${!isActive}\n`);
    if (!isActive) return;
  }
  if (!isActive) {
    const findUpload = async () => {
      const { items } = await workerApi("/versions");
      return items.find(
        ({ annotations }) =>
          annotations?.["workers/message"] === annotation &&
          annotations?.["workers/tag"] === RELEASE_SHA.slice(0, 16),
      )?.id;
    };
    let version = await findUpload();
    if (!version) {
      uploadWithExistingBindings(active.bindings);
      version = await findUpload();
    }
    requireEvidence(
      uuid.test(version),
      "Cloudflare did not list the exact uploaded release",
    );
    const uploaded = await workerApi(`/versions/${version}`);
    verifyBindings(active.bindings, uploaded.resources?.bindings);
    const unchanged = await activeDeployment();
    requireEvidence(
      unchanged.deployment === active.deployment,
      "Active deployment changed during upload",
    );
    execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "versions",
        "deploy",
        `${version}@100%`,
        "--env=",
        "--message",
        annotation,
        "--yes",
      ],
      { stdio: "inherit" },
    );
    active = await activeDeployment();
  }

  requireEvidence(
    active.message === annotation && active.tag === RELEASE_SHA.slice(0, 16),
    "Active Worker version does not prove the released commit",
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Cloudflare Worker \`${WORKER_NAME}\`, deployment \`${active.deployment}\`, version \`${active.id}\`.\n`,
  );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${active.id}\n`);
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
