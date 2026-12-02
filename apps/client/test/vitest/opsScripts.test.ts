import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const emergencyStopScript = join(repositoryRoot, "ops/emergency-stop.sh");
const buildRuntimeScript = join(repositoryRoot, "ops/build-runtime.sh");
const temporaryDirectories: string[] = [];

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "morpho-emergency-stop-test-"));
  temporaryDirectories.push(directory);
  const sourceConfig = join(directory, "source-config");
  const runtimeConfig = join(directory, "runtime-config");
  const launchctl = join(directory, "launchctl-fixture");
  await writeFile(
    launchctl,
    [
      "#!/bin/sh",
      'case "$MOCK_BOOTOUT_MODE" in',
      "  success) exit 0 ;;",
      '  not-loaded) echo "Boot-out failed: 3: No such process" >&2; exit 3 ;;',
      '  failure) echo "Boot-out failed: Operation not permitted" >&2; exit 1 ;;',
      "esac",
      "exit 2",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return { directory, sourceConfig, runtimeConfig, launchctl };
}

function runEmergencyStop(
  paths: Awaited<ReturnType<typeof fixture>>,
  bootoutMode: "success" | "not-loaded" | "failure",
) {
  return spawnSync("/bin/zsh", [emergencyStopScript], {
    encoding: "utf8",
    env: {
      HOME: paths.directory,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: paths.directory,
      MOCK_BOOTOUT_MODE: bootoutMode,
      LIQUIDATOR_LABEL: "test.liquidator",
      LIQUIDATOR_PLIST_PATH: join(paths.directory, "test.plist"),
      LIQUIDATOR_SOURCE_ENV_PATH: paths.sourceConfig,
      LIQUIDATOR_RUNTIME_ENV_PATH: paths.runtimeConfig,
      LIQUIDATOR_LAUNCHCTL_BIN: paths.launchctl,
    },
  });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("emergency stop", () => {
  it("accepts an already-unloaded service and verifies flexible LIVE_TRADING syntax", async () => {
    const paths = await fixture();
    await writeFile(paths.sourceConfig, "  LIVE_TRADING = true  \n");
    await writeFile(paths.runtimeConfig, "LIVE_TRADING=true \r\n");

    const result = runEmergencyStop(paths, "not-loaded");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("already not loaded");
    expect(result.stdout).toContain("LIVE_TRADING=false verified");
    expect(await readFile(paths.sourceConfig, "utf8")).toBe("LIVE_TRADING=false\n");
    expect(await readFile(paths.runtimeConfig, "utf8")).toBe("LIVE_TRADING=false\n");
  });

  it("returns nonzero instead of claiming success when bootout genuinely fails", async () => {
    const paths = await fixture();
    await writeFile(paths.sourceConfig, "LIVE_TRADING=true\n");
    await writeFile(paths.runtimeConfig, "LIVE_TRADING=true\n");

    const result = runEmergencyStop(paths, "failure");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Failed to stop LaunchAgent");
    expect(result.stderr).toContain("Emergency stop incomplete");
    expect(result.stdout).not.toContain("Liquidator stopped;");
  });

  it("returns nonzero when the post-edit LIVE_TRADING check cannot be satisfied", async () => {
    const paths = await fixture();
    await writeFile(paths.sourceConfig, "NOT_LIVE_TRADING=true\n");
    await writeFile(paths.runtimeConfig, "NOT_LIVE_TRADING=true\n");

    const result = runEmergencyStop(paths, "success");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not verify LIVE_TRADING=false");
    expect(result.stdout).not.toContain("Liquidator stopped;");
  });
});

describe("runtime build", () => {
  it("builds workspace dist packages before invoking esbuild", async () => {
    const source = await readFile(buildRuntimeScript, "utf8");
    const workspaceBuild = source.indexOf("\npnpm build\n");
    const bundleBuild = source.indexOf('\n"$ESBUILD" "$PROJECT_ROOT/apps/client/src/script.ts"');

    expect(source).toContain("set -euo pipefail");
    expect(workspaceBuild).toBeGreaterThan(0);
    expect(bundleBuild).toBeGreaterThan(workspaceBuild);
  });
});
