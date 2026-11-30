import * as core from "@actions/core";
import * as github from "@actions/github";
import Limrun, {
  inferBuildTarget,
  parseBuildSettingEntries,
  retryTransient,
  waitForRbeRunning,
  writeRbeWorkspaceFiles,
  type XcodeClient,
  type XcodeProjectConfig,
} from "@limrun/api/index.js";
import { spawn } from "child_process";
import { existsSync, statSync } from "fs";
import { join, resolve } from "path";
import { postOrUpdateComment, updateCommentClosed } from "./comment.ts";
import { attachMediaToPullRequest } from "./media.ts";
import { buildPreviewUrl } from "./preview-url.ts";

import { getSnapshotConfig, restoreSnapshot, deleteWithSnapshot } from "./snapshot.ts";

const IS_POST_RUN_STATE = "is-post-run";
const CLEANUP_LABEL_SELECTOR_STATE = "cleanup-label-selector";
const supportedPreviewModels = ["iphone", "iphone-duo", "ipad"] as const;

type PreviewModel = (typeof supportedPreviewModels)[number];

function getOptionalInput(name: string): string | undefined {
  return core.getInput(name) || undefined;
}

function getMediaAttachments(): string[] {
  return core
    .getInput("media")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function getXcodeProjectConfig(): XcodeProjectConfig {
  return {
    project: getOptionalInput("project"),
    workspace: getOptionalInput("workspace"),
    scheme: getOptionalInput("scheme"),
    sdk: core.getInput("sdk") as XcodeProjectConfig["sdk"],
  };
}

/** The Xcode major to build with, or undefined for the sandbox default. */
function getXcodeVersion(): string | undefined {
  const value = core.getInput("xcode-version").trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`xcode-version must be an Xcode major such as 27, got "${value}"`);
  }
  return value;
}

/**
 * The private tunnel the preview simulator attaches to, or undefined. A
 * malformed name fails the run before the build, not when a reviewer opens
 * the preview.
 */
function getTunnel(): string | undefined {
  const value = core.getInput("tunnel").trim();
  if (!value) return undefined;
  if (value.length > 63 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(value)) {
    throw new Error(
      `tunnel must be a private tunnel's name: lowercase letters, digits and dashes, at most 63 characters, got "${value}"`
    );
  }
  return value;
}

/**
 * The key the organization's saved simulator state is kept under, or
 * undefined. The key rides in the preview link and becomes a URL path segment
 * on the API, so it is checked here with the rule the server applies. A
 * `{user}` placeholder is allowed: the console replaces it with the signed-in
 * reviewer's email address when the link opens, which gives each reviewer their
 * own state under one link.
 */
function getSimulatorSnapshotKey(): string | undefined {
  const snapshot = core.getInput("simulator-snapshot-key").trim();
  const legacy = core.getInput("device-state-key").trim();
  if (snapshot && legacy && snapshot !== legacy) {
    throw new Error("simulator-snapshot-key and device-state-key must match when both are set");
  }
  const value = snapshot || legacy;
  if (!value) return undefined;
  const expanded = value.split("{user}").join("user");
  if (expanded.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._@:+-]*$/.test(expanded)) {
    throw new Error(
      `simulator-snapshot-key must be letters, digits and . _ - @ : + after the first character, at most 128 characters, optionally with {user}, got "${value}"`
    );
  }
  return value;
}

/**
 * What the preview runs on: a Mac for a macosx build, which a macOS instance installs, and an iOS
 * simulator for every other SDK.
 */
export function getPreviewPlatform(sdk: string): "ios" | "macos" {
  return sdk.trim().toLowerCase() === "macosx" ? "macos" : "ios";
}

/**
 * Inputs a Mac preview cannot take: nothing in the guest opens a URL, a simulator snapshot holds
 * a simulator's state, and the Bazel path uploads simulator builds.
 */
export function macosUnsupportedInputs(inputs: { openUrl: string; simulatorSnapshot?: string; model: string; bazel: boolean }): string[] {
  return [
    ...(inputs.openUrl.trim() ? ["open-url"] : []),
    ...(inputs.simulatorSnapshot ? ["simulator-snapshot-key"] : []),
    ...(inputs.model.trim() && inputs.model.trim().toLowerCase() !== "iphone" ? ["model"] : []),
    ...(inputs.bazel ? ["a Bazel workspace"] : []),
  ];
}

function getPreviewModel(): PreviewModel {
  const model = (core.getInput("model") || "iphone").trim().toLowerCase();
  if (supportedPreviewModels.includes(model as PreviewModel)) {
    return model as PreviewModel;
  }
  throw new Error(`model must be one of: ${supportedPreviewModels.join(", ")}`);
}

function getBuildSettings(): Record<string, string> | undefined {
  const raw = core.getInput("build-settings");
  if (!raw.trim()) {
    return undefined;
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  // parseBuildSettingEntries owns the contract (KEY=VALUE parse, structural
  // validation, dedup, size limits) so it stays in lockstep with the SDK; the
  // server is authoritative on which keys are allowed. We only add
  // Actions-specific secret masking, and only for the APP_CONFIG_* namespace
  // (standard build settings like SWIFT_ACTIVE_COMPILATION_CONDITIONS are not
  // secret and should stay visible in CI logs).
  const settings = parseBuildSettingEntries(lines);
  if (settings) {
    for (const [key, value] of Object.entries(settings)) {
      if (key.startsWith("APP_CONFIG_")) {
        core.setSecret(value);
      }
    }
  }
  return settings;
}

function getPreviewLabels(owner: string, repo: string, prNumber: number, platform: string): Record<string, string> {
  return {
    managed_by: "ios-preview-action",
    github_owner: owner,
    github_repo: repo,
    github_pr: String(prNumber),
    github_platform: platform,
  };
}

function toLabelSelector(labels: Record<string, string>): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

async function cleanupXcodeInstances(client: Limrun, labelSelector: string): Promise<void> {
  for await (const instance of client.xcodeInstances.list({
    labelSelector,
    state: "creating,assigned,ready,unknown",
  })) {
    try {
      core.info(`Deleting Xcode instance ${instance.metadata.id}...`);
      await deleteWithSnapshot(client, instance.metadata.id, !!getSnapshotConfig()?.key);
    } catch (err) {
      core.warning(`Failed to delete or publish snapshot for ${instance.metadata.id}: ${err}`);
    }
  }
}

/** Bazel mode applies only when project-path itself is the workspace root
 *  (matching the documented contract); an ancestor marker (e.g. a monorepo's
 *  root MODULE.bazel above an xcodebuild app) must not flip the mode. */
function isBazelWorkspaceRoot(dir: string): boolean {
  return ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"].some((marker) =>
    existsSync(join(dir, marker))
  );
}

/** PATH lookup only: actually invoking bazelisk would download a Bazel release. */
function bazeliskAvailable(): boolean {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  return (process.env.PATH ?? "")
    .split(process.platform === "win32" ? ";" : ":")
    .filter(Boolean)
    .some((dir) => exts.some((ext) => existsSync(join(dir, `bazelisk${ext}`))));
}

function runBazelisk(args: string[], cwd: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    core.info(`$ bazelisk ${args.join(" ")}`);
    const child = spawn("bazelisk", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    // Bazel writes its progress to stderr; log both streams as info.
    child.stdout.on("data", (chunk) => logChunk(chunk.toString(), core.info));
    child.stderr.on("data", (chunk) => logChunk(chunk.toString(), core.info));
    child.on("error", (err: NodeJS.ErrnoException) => {
      reject(
        err.code === "ENOENT"
          ? new Error(
              "bazelisk not found on PATH. Install it in a prior step (e.g. bazel-contrib/setup-bazel)."
            )
          : err
      );
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolvePromise();
      } else if (signal) {
        // e.g. OOM-killed on a memory-starved runner, or job cancellation.
        reject(new Error(`bazel build was killed by ${signal}`));
      } else {
        reject(new Error(`bazel build failed with exit code ${code}`));
      }
    });
  });
}

async function buildWithBazel(
  xcode: XcodeClient,
  workspaceRoot: string,
  target: string,
  assetName: string
): Promise<void> {
  core.info("Starting remote build execution...");
  const initial = await retryTransient(() => xcode.startRbe(), { log: core.info });
  const status = await waitForRbeRunning(xcode, initial);
  core.info(`Remote build execution ready (Xcode ${status.xcodeVersion}).`);

  // Bind before writing the config so a busy default port (a concurrent job on
  // the same self-hosted runner) picks a free one instead of failing the job.
  const tunnel = await xcode.startRbeTunnel({ port: 0 });
  try {
    writeRbeWorkspaceFiles(workspaceRoot, status.xcodeVersion, tunnel.address.port);
    await runBazelisk(["--digest_function=sha256", "build", "--config=limrun", target], workspaceRoot);
    core.info(`Uploading the built app as asset "${assetName}"...`);
    // No retry wrapper: the SDK retries transient errors and the build-record
    // race internally.
    const result = await xcode.uploadLatestRbeBuild({ assetName });
    core.info(`Uploaded ${result.appName}.`);
  } finally {
    // No stopRbe: the instance is deleted right after, which tears the stack
    // down with it, and a ~20s stop would only slow the job down.
    tunnel.close();
  }
}

export async function runPost(): Promise<void> {
  const apiKey = core.getInput("api-key", { required: true });
  core.setSecret(apiKey);

  const labelSelector = core.getState(CLEANUP_LABEL_SELECTOR_STATE);
  if (!labelSelector) {
    core.info("No Xcode cleanup state found, skipping post cleanup.");
    return;
  }

  const client = new Limrun({ apiKey });
  await cleanupXcodeInstances(client, labelSelector);
}

export async function runMain(): Promise<void> {
  const apiKey = core.getInput("api-key", { required: true });
  core.setSecret(apiKey);
  // Mark the main step immediately so the GitHub Actions post hook
  // always routes into runPost(), even if main exits early.
  core.saveState(IS_POST_RUN_STATE, "true");
  const consoleUrl = process.env.LIMRUN_CONSOLE_URL || "https://console.limrun.com";
  const ghToken = core.getInput("github-token");
  if (ghToken) {
    core.setSecret(ghToken);
  }
  const client = new Limrun({ apiKey });
  const projectPath = core.getInput("project-path") || ".";
  const mediaAttachments = getMediaAttachments();
  const mediaToken = core.getInput("media-token");
  if (mediaToken) {
    core.setSecret(mediaToken);
  }

  const { payload } = github.context;
  const pr = payload.pull_request;
  if (!pr) {
    core.setFailed("This action only works on pull_request events.");
    return;
  }

  const owner = github.context.repo.owner;
  const repo = github.context.repo.repo;
  const prNumber = pr.number;
  const sha = pr.head.sha;
  const action = payload.action;
  const platform = getPreviewPlatform(core.getInput("sdk"));
  const labels = getPreviewLabels(owner, repo, prNumber, platform);
  if (action !== "closed") {
    labels.github_run_id = String(github.context.runId);
    labels.github_run_attempt = String(github.context.runAttempt);
  }
  const labelSelector = toLabelSelector(labels);

  const assetName = `preview/${owner}/${repo}/pr-${prNumber}-${platform}`;
  if (assetName.includes("..")) {
    core.setFailed("Asset name must not contain '..'");
    return;
  }

  core.saveState(CLEANUP_LABEL_SELECTOR_STATE, labelSelector);

  if (action === "closed") {
    try {
      core.info("PR closed, cleaning up asset...");
      try {
        await cleanupXcodeInstances(client, labelSelector);
      } catch (err) {
        core.warning(`Failed to delete asset: ${err}`);
      }
      if (ghToken) {
        try {
          await updateCommentClosed(ghToken, owner, repo, prNumber, platform);
        } catch (err) {
          core.warning(`Failed to update comment: ${err}`);
        }
      }
    } catch (err) {
      core.warning(`Failed to cleanup asset: ${err}`);
    }
    return;
  }

  if (!["opened", "synchronize", "reopened", "labeled"].includes(action as string)) {
    core.info(`Ignoring PR action "${action}", nothing to do.`);
    return;
  }

  // GitHub accepts attachment uploads only from user tokens, so fail before the
  // build instead of after it.
  if (mediaAttachments.length > 0 && !mediaToken) {
    core.setFailed("media-token is required when the media input is set.");
    return;
  }
  if (mediaToken.startsWith("ghs_")) {
    core.setFailed(
      "media-token must be a user token (personal access token or OAuth); GitHub rejects app installation tokens such as github.token for attachments."
    );
    return;
  }

  const previewModel = getPreviewModel();
  const xcodeVersion = getXcodeVersion();
  const tunnel = getTunnel();
  const simulatorSnapshotKey = getSimulatorSnapshotKey();
  const buildSettings = getBuildSettings();
  const prepare = core.getInput("prepare", { trimWhitespace: false });
  const snapshot = getSnapshotConfig();

  if (!existsSync(projectPath)) {
    core.setFailed(`project-path "${projectPath}" does not exist.`);
    return;
  }
  if (!statSync(projectPath).isDirectory()) {
    core.setFailed(`project-path "${projectPath}" must be a directory.`);
    return;
  }

  // A Bazel workspace at project-path switches the build to remote build
  // execution: bazel runs here on the runner with Apple actions executing on
  // the instance, so nothing is synced and xcodebuild inputs don't apply.
  const workspaceRoot = resolve(projectPath);
  const bazelMode = isBazelWorkspaceRoot(workspaceRoot);
  if (platform === "macos") {
    const unsupported = macosUnsupportedInputs({
      openUrl: core.getInput("open-url"),
      simulatorSnapshot: simulatorSnapshotKey,
      model: core.getInput("model"),
      bazel: bazelMode,
    });
    if (unsupported.length > 0) {
      core.setFailed(`${unsupported.join(", ")} does not apply to a macOS preview (sdk: macosx).`);
      return;
    }
  }
  const bazelTarget = getOptionalInput("bazel-target");
  let resolvedBazelTarget: string | undefined;
  if (bazelTarget && !bazelMode) {
    core.setFailed(
      `bazel-target is set but project-path "${projectPath}" is not a Bazel workspace root ` +
        "(no MODULE.bazel, WORKSPACE, or WORKSPACE.bazel there)."
    );
    return;
  }
  if (bazelMode) {
    // Silently dropping explicit xcodebuild config would build a different
    // artifact than the workflow declares; fail loud instead.
    const xcodebuildOnly = ["project", "workspace", "scheme"].filter((name) => getOptionalInput(name));
    if (buildSettings) xcodebuildOnly.push("build-settings");
    if (prepare.trim()) xcodebuildOnly.push("prepare");
    if (snapshot) xcodebuildOnly.push("Xcode snapshot inputs");
    if (xcodebuildOnly.length > 0) {
      core.setFailed(
        `${xcodebuildOnly.join(", ")} only applies to xcodebuild projects, but project-path is a ` +
          "Bazel workspace. For Bazel builds, configure via BUILD files or user.limrun.bazelrc."
      );
      return;
    }
    // Resolve the target and check for bazelisk before creating the instance,
    // so config errors don't cost a full instance boot.
    resolvedBazelTarget = bazelTarget ?? inferBuildTarget(workspaceRoot) ?? undefined;
    if (!resolvedBazelTarget) {
      core.setFailed(
        "Could not infer a single app target in the Bazel workspace; set the bazel-target input (e.g. //App)."
      );
      return;
    }
    if (!bazeliskAvailable()) {
      core.setFailed(
        "bazelisk not found on PATH. Install it in a prior step (e.g. bazel-contrib/setup-bazel)."
      );
      return;
    }
  }

  try {
    core.info("Creating Xcode instance...");
    const xcodeInstance = await client.xcodeInstances.create({
      wait: true,
      ...(snapshot && { spec: { snapshot } }),
      metadata: {
        displayName: `${repo} PR #${prNumber} preview`,
        labels,
      },
    });
    core.info(`Xcode instance ready: ${xcodeInstance.metadata.id}`);

    if (snapshot) await restoreSnapshot(client, xcodeInstance.metadata.id);
    const xcode = await client.xcodeInstances.createClient({ instance: xcodeInstance });
    if (xcodeVersion) {
      // One round trip: the daemon answers alreadyBound for a no-op, before any busy check.
      const result = await xcode.setXcode(xcodeVersion);
      if (!result.alreadyBound) {
        core.info(`Sandbox now uses Xcode ${result.bound.version} (${result.bound.build}); the previous version's build cache is invalidated, so the next build starts cold.`);
      }
    }

    if (resolvedBazelTarget) {
      await buildWithBazel(xcode, workspaceRoot, resolvedBazelTarget, assetName);
    } else {
      core.info(`Syncing project from ${projectPath}...`);
      await xcode.sync(projectPath, { watch: false, install: false });

      if (prepare.trim()) {
        core.info("Preparing the project...");
        const command = xcode.run(`set -e\n${prepare}`);
        command.command.on("data", (chunk) => logChunk(chunk.toString(), core.info, "$ "));
        command.stdout.on("data", (chunk) => logChunk(chunk.toString(), core.info));
        command.stderr.on("data", (chunk) => logChunk(chunk.toString(), core.warning));
        const result = await command;
        if (result.exitCode !== 0 || result.status !== "SUCCEEDED") {
          throw new Error(`Preparation ${result.status} with exit code ${result.exitCode}`);
        }
      }

      core.info(`Building project and uploading asset "${assetName}"...`);
      const build = xcode.xcodebuild(getXcodeProjectConfig(), {
        upload: { assetName },
        ...(buildSettings && { buildSettings }),
      });

      build.command.on("data", (chunk) => logChunk(chunk.toString(), core.info, "$ "));
      build.stdout.on("data", (chunk) => logChunk(chunk.toString(), core.info));
      build.stderr.on("data", (chunk) => logChunk(chunk.toString(), core.warning));

      const result = await build;
      if (result.exitCode !== 0) {
        throw new Error(`xcodebuild failed with exit code ${result.exitCode}`);
      }
    }
  } finally {
    await cleanupXcodeInstances(client, labelSelector);
  }

  const previewUrl = buildPreviewUrl(consoleUrl, assetName, platform === "macos" ? "macos" : previewModel, {
    env: core.getInput("env", { trimWhitespace: false }),
    openUrl: core.getInput("open-url"),
    tunnel,
    simulatorSnapshot: simulatorSnapshotKey,
  });
  core.info(`Preview URL: ${previewUrl}`);
  core.setOutput("preview-url", previewUrl);
  core.setOutput("asset-name", assetName);

  if (ghToken) {
    try {
      await postOrUpdateComment(ghToken, owner, repo, prNumber, platform, sha, previewUrl);
      core.info("PR comment posted.");
    } catch (err) {
      core.warning(`Failed to post comment: ${err}`);
    }
  } else {
    core.warning("github-token not available, skipping PR comment.");
  }

  if (mediaAttachments.length > 0) {
    await attachMediaToPullRequest(mediaToken, owner, repo, prNumber, mediaAttachments);
    core.info("PR media attached.");
  }
}

function logChunk(
  chunk: string,
  log: (message: string) => void,
  prefix = ""
): void {
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      log(`${prefix}${trimmed}`);
    }
  }
}

