import { afterEach, describe, expect, test } from "bun:test";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  resetBundleConfigForTests,
  setBundleConfigForTests,
} from "../../extensions/infra/lib/bundle-config.js";
import tensorxProvider, { formatPoolStatus } from "../../extensions/my-stuff/tensorx-provider.js";
import { createMockExtensionAPI } from "../helpers/mock-extension-api.js";
import { createTempPiEnv, writeJson } from "../helpers/temp-env.js";

const realAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  resetBundleConfigForTests();
  if (realAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = realAgentDir;
});

/**
 * Each case runs against a throwaway agent directory. The seeded keys file is
 * asserted inside it, which also proves the redirect held and no case reached the
 * real one.
 */
async function withAgentDir(
  keys: unknown | undefined,
  run: (agentDir: string) => Promise<void> | void,
): Promise<void> {
  const env = await createTempPiEnv();
  try {
    const agentDir = env.agentDir;
    await writeJson(path.join(agentDir, "auth.json"), { tensorx: { key: "sk-from-auth" } });
    if (keys !== undefined) await writeJson(path.join(agentDir, "tensorx-keys.json"), keys);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await run(agentDir);
  } finally {
    await env.cleanup();
  }
}

describe("tensorx provider registration", () => {
  test("registers the catalog with rotation once the pool holds two keys", async () => {
    await withAgentDir(
      {
        keys: [
          { key: "sk-one-aaaaaaaaaaaaaa", label: "one" },
          { key: "sk-two-bbbbbbbbbbbbbb", label: "two" },
        ],
      },
      () => {
        const { pi, providers, commands } = createMockExtensionAPI();

        tensorxProvider(pi);

        const provider = providers.get("tensorx");
        expect(provider?.baseUrl).toBe("https://api.tensorx.ai/v1");
        expect(provider?.api).toBe("openai-completions");
        expect(typeof provider?.streamSimple).toBe("function");
        expect(commands).toContain("tensorx");
      },
    );
  });

  test("registers without rotation when only one key is configured", async () => {
    await withAgentDir({ keys: [{ key: "sk-only-aaaaaaaaaaaa", label: "only" }] }, () => {
      const { pi, providers } = createMockExtensionAPI();

      tensorxProvider(pi);

      expect(providers.get("tensorx")?.streamSimple).toBeUndefined();
    });
  });

  test("falls back to the auth.json credential on a first run", async () => {
    await withAgentDir(undefined, (agentDir) => {
      const { pi, providers } = createMockExtensionAPI();

      tensorxProvider(pi);

      expect(providers.get("tensorx")?.streamSimple).toBeUndefined();
      expect(existsSync(path.join(agentDir, "tensorx-keys.json"))).toBe(true);
    });
  });

  test("registers three decision models with TensorX limits and prices", async () => {
    await withAgentDir([], () => {
      const { pi, providers } = createMockExtensionAPI();
      tensorxProvider(pi);

      const provider = providers.get("tensorx") as ProviderConfig;
      const classifiers = provider.models?.filter((model) => model.type === "classifier");
      expect(
        classifiers?.map(({ id, input, contextWindow, cost }) => [
          id,
          input,
          contextWindow,
          cost.input,
        ]),
      ).toEqual([
        ["cloudflare/clef-flash", ["text", "image"], 16_384, 0.09],
        ["cloudflare/clef-2", ["text", "image"], 16_384, 0.24],
        ["nvidia/nemotron-3.5-decision-8b", ["text"], 131_072, 0.05],
      ]);
      for (const model of classifiers ?? []) {
        expect(model.cost.output).toBe(0);
        expect(model.api).toBe("typesafe-system-one");
      }
    });
  });

  test("classifies through System One without replaying failed requests", async () => {
    await withAgentDir([], async () => {
      const { pi, providers } = createMockExtensionAPI();
      tensorxProvider(pi);

      const provider = providers.get("tensorx") as ProviderConfig;
      const classify = provider.classifiers?.["typesafe-system-one"]?.classify;
      const model = provider.models?.find((model) => model.id === "cloudflare/clef-2");
      if (!classify || model?.type !== "classifier") throw new Error("Missing Clef 2 classifier");

      const state = { report: "Checkout is unavailable" };
      const outage = { instructions: "Is checkout down?", criteria: { true: "Down", false: "Up" } };
      const requests: { url: string; headers: Headers; body: unknown }[] = [];
      const send = (response: () => Response) =>
        classify(
          { ...model, provider: "tensorx", api: "typesafe-system-one", baseUrl: provider.baseUrl! },
          {
            state,
            questions: { outage: { type: "bool", ...outage } },
            images: [{ type: "image", data: "c3R1Yg==", mimeType: "image/png" }],
          },
          {
            apiKey: "fixture-key",
            fetch: (async (url, init) => {
              requests.push({
                url: String(url),
                headers: new Headers(init?.headers),
                body: JSON.parse(String(init?.body)),
              });
              return response();
            }) as typeof fetch,
          },
        );

      const result = await send(() =>
        Response.json({
          answers: { outage: { type: "noul", noul: 0.95 } },
          usage: { input_tokens: 1000, output_tokens: 0 },
        }),
      );
      expect(result.stopReason).toBe("stop");
      expect(result.answers).toEqual({ outage: { type: "bool", probability: 0.95 } });
      expect(result.usage?.cost.total).toBeCloseTo(0.00024, 10);
      expect(requests[0]?.url).toBe("https://api.tensorx.ai/v1/systemone");
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer fixture-key");
      expect(requests[0]?.headers.has("typesafe-danger-zone-images")).toBe(false);
      expect(requests[0]?.body).toEqual({
        model: "cloudflare/clef-2",
        state,
        questions: { outage: { type: "noul", ...outage } },
        images: ["data:image/png;base64,c3R1Yg=="],
      });

      expect((await send(() => new Response("gateway timeout", { status: 504 }))).stopReason).toBe(
        "error",
      );
      expect(requests).toHaveLength(2);
    });
  });

  test("keeps the DeepSeek chat-template thinking wiring intact", async () => {
    await withAgentDir({ keys: [{ key: "sk-only-aaaaaaaaaaaa" }] }, () => {
      const { pi, providers } = createMockExtensionAPI();

      tensorxProvider(pi);

      const provider = providers.get("tensorx") as ProviderConfig;
      const models = provider.models!.filter(
        (model): model is Extract<ProviderModelConfig, { type?: "chat" }> =>
          model.type === undefined || model.type === "chat",
      );
      const deepseek = models.find((entry) => entry.id === "deepseek/deepseek-v4-pro");
      const glm = models.find((entry) => entry.id === "z-ai/glm-5.3-flash");

      expect(deepseek?.compat.thinkingFormat).toBe("chat-template");
      expect(deepseek?.compat.chatTemplateKwargs).toEqual({
        thinking: { $var: "thinking.enabled" },
      });
      expect(deepseek?.compat.maxTokensField).toBe("max_tokens");
      expect(glm?.compat.thinkingFormat).toBeUndefined();
      expect(glm?.compat.supportsReasoningEffort).toBe(true);
      expect(deepseek?.compat.supportsReasoningEffort).toBe(false);
      expect(glm?.thinkingLevelMap).toMatchObject({ off: "none", low: "low", medium: "high" });
      expect(deepseek?.thinkingLevelMap).toBeUndefined();
      expect(models).toHaveLength(9);
    });
  });
});

/**
 * advisor drives pi with its own bundle settings
 * (`advisorlib/advisor-pi-settings.json`) and turns the `myStuff` feature flag off,
 * which disables every other extension in this folder. advisor selects `tensorx` as
 * its provider, so this entrypoint has to stay outside that flag or every advisor run
 * loses its model. Adding `featureFlag: "myStuff"` here to match the neighbouring
 * files is the tidy-up that would break it.
 */
describe("tensorx provider under advisor's bundle settings", () => {
  const ADVISOR_SETTINGS = {
    featureFlags: { ccLike: true, myStuff: false, headless: true },
    extensions: {
      "background-tasks": { enabled: false },
      "skill-tool": { enabled: false },
      subagents: { enabled: false },
    },
  };

  test("still registers when myStuff is off", async () => {
    await withAgentDir(
      { keys: [{ key: "sk-one-aaaaaaaaaaaaaa" }, { key: "sk-two-bbbbbbbbbbbb" }] },
      () => {
        const { pi, providers } = createMockExtensionAPI();
        setBundleConfigForTests(ADVISOR_SETTINGS);

        tensorxProvider(pi);

        expect(providers.has("tensorx")).toBe(true);
        expect(typeof providers.get("tensorx")?.streamSimple).toBe("function");
      },
    );
  });

  test("an explicit per-extension disable still switches it off", async () => {
    await withAgentDir({ keys: [{ key: "sk-one-aaaaaaaaaaaaaa" }] }, () => {
      const { pi, providers } = createMockExtensionAPI();
      setBundleConfigForTests({
        ...ADVISOR_SETTINGS,
        extensions: { ...ADVISOR_SETTINGS.extensions, "tensorx-provider": { enabled: false } },
      });

      tensorxProvider(pi);

      expect(providers.has("tensorx")).toBe(false);
    });
  });
});

describe("formatPoolStatus", () => {
  test("points at the keys file when the pool is empty", () => {
    expect(formatPoolStatus([], "/tmp/tensorx-keys.json")).toContain("/tmp/tensorx-keys.json");
  });

  test("renders state per key without exposing key material", () => {
    const output = formatPoolStatus(
      [
        {
          label: "one",
          masked: "sk-one…aaaa",
          enabled: true,
          inFlight: 1,
          ok: 4,
          rateLimited: 2,
          invalid: 0,
          errors: 0,
          cooldownRemainingMs: 12_000,
          cooldownReason: "rate_limited",
        },
        {
          label: "two",
          masked: "sk-two…bbbb",
          enabled: false,
          inFlight: 0,
          ok: 0,
          rateLimited: 0,
          invalid: 1,
          errors: 0,
          cooldownRemainingMs: 0,
        },
      ],
      "/tmp/tensorx-keys.json",
    );

    expect(output).toContain("one (sk-one…aaaa)  limited 12s");
    expect(output).toContain("two (sk-two…bbbb)  disabled");
    expect(output).not.toContain("sk-one-");
  });
});
