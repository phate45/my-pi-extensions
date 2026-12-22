import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCompatibilityEnv } from "../../scripts/compat.js";
import { createTempPiEnv, writeJson } from "../helpers/temp-env.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const hostModules = path.join(repo, "node_modules");
const sdk = path.join(hostModules, "@earendil-works/pi-coding-agent");
const probe = "tests/probes/capture-extension-state.ts";

test("Node Pi loads the runtime bundle without a locally resolvable SDK", async () => {
  const env = await createTempPiEnv();
  try {
    const bundle = path.join(env.rootDir, "bundle");
    const manifest = await Bun.file(path.join(repo, "package.json")).json();
    await writeJson(path.join(bundle, "package.json"), manifest);
    // Pi resolves real paths, so symlinking the source would expose the checkout's dev dependencies.
    await cp(path.join(repo, "extensions"), path.join(bundle, "extensions"), { recursive: true });
    await mkdir(path.join(bundle, "tests/probes"), { recursive: true });
    await cp(path.join(repo, probe), path.join(bundle, probe));
    for (const dependency of Object.keys(manifest.dependencies)) {
      const target = path.join(bundle, "node_modules", dependency);
      await mkdir(path.dirname(target), { recursive: true });
      await symlink(path.join(hostModules, dependency), target, "junction");
    }
    await writeJson(path.join(env.agentDir, "settings.json"), { packages: [bundle] });

    const output = path.join(env.outputDir, "state.json");
    const { bin } = await Bun.file(path.join(sdk, "package.json")).json();
    const result = spawnSync(
      "node",
      [
        path.join(sdk, bin.pi),
        "--approve",
        "--no-session",
        "--tools",
        "+codemode",
        "-e",
        path.join(bundle, probe),
        "-p",
      ],
      {
        cwd: env.projectDir,
        env: {
          ...createCompatibilityEnv(env.rootDir),
          // Match the pnpm launcher: Node can see host packages through its require fallback.
          NODE_PATH: hostModules,
          NODE_OPTIONS: "",
          MY_PI_EXTENSIONS_TEST_OUTPUT: output,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    if (result.error) throw result.error;
    const diagnostics = `${result.stdout}\n${result.stderr}`;
    expect(diagnostics).not.toMatch(/Failed to load extension/i);
    expect(result.status, diagnostics).toBe(0);
    const state = JSON.parse(await readFile(output, "utf8"));
    expect(state.loadedExtensions).toContainEqual(
      expect.objectContaining({ path: path.join(bundle, "extensions/cc-like/index.ts") }),
    );
    expect(state.tools).toContain("codemode");
    expect(state.tensorxClassifiers.sort()).toEqual([
      "cloudflare/clef-2",
      "cloudflare/clef-flash",
      "nvidia/nemotron-3.5-decision-8b",
    ]);
  } finally {
    await env.cleanup();
  }
}, 20_000);
