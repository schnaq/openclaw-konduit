import { describe, expect, it } from "vitest";
import {
  buildKonduitProvider,
  KONDUIT_BASE_URL,
  manifest,
  PROVIDER_ID,
  konduitLiveModelDiscovery,
  projectKonduitLiveModels,
  resolveKonduitRuntimeModel,
} from "./catalog.js";

describe("the manifest", () => {
  it("declares the provider, the usage contract and the key variable", () => {
    expect(manifest.providers).toEqual([PROVIDER_ID]);
    expect(manifest.contracts.usageProviders).toEqual([PROVIDER_ID]);
    expect(manifest.setup.providers[0]).toMatchObject({ id: PROVIDER_ID, envVars: ["KONDUIT_API_KEY"] });
  });

  // "runtime", not "refreshable": OpenClaw 2026.9.4 overlays the manifest rows
  // of a refreshable (or static) provider onto every row discovery returns for
  // the same id — input, context window and reasoning included — so a model
  // konduit starts serving images for would stay text-only until a plugin
  // release. Runtime rows are left out of that overlay, which leaves konduit's
  // own GET /v1/models authoritative and the manifest as the offline seed.
  it("declares its catalog runtime-owned, so live metadata wins over the manifest", () => {
    expect(manifest.modelCatalog.discovery).toEqual({ [PROVIDER_ID]: "runtime" });
  });

  it("names a default model it also lists", () => {
    const catalog = manifest.modelCatalog.providers.konduit;
    expect(catalog.models.length).toBeGreaterThan(0);
    expect(catalog.models.map((model) => model.id)).toContain(catalog.defaultModel);
  });
});

describe("the manifest's models", () => {
  // Retired in konduit catalogue v38 and v48, but still served according to the
  // snapshot of v35 that `npm run catalog -- --snapshot` reads. OpenClaw offers
  // what the manifest lists, and a request to one of these is a 404. An id
  // konduit serves again comes off this list.
  it("leave out the deployments konduit has retired since the snapshot", () => {
    const listed = manifest.modelCatalog.providers.konduit.models.map((model) => model.id);
    const retired = [
      "hetzner/qwen3.6-35b-a3b:fp8",
      "hetzner/qwen3.8-27b",
      "stackit/gemma-3-27b-it",
      "stackit/qwen3.6-27b",
    ];
    expect(listed.filter((id) => retired.includes(id))).toEqual([]);
  });

  // The rows are generated, and OpenClaw routes a listed model by its row, so a
  // change in mapModel reaches a user only once the list is regenerated.
  it("carry the reasoning_effort switch mapModel writes", () => {
    const { models } = manifest.modelCatalog.providers.konduit;
    expect(models.filter((model) => model.compat.supportsReasoningEffort !== false).map((model) => model.id)).toEqual([]);
  });

  it("price a cached prompt token, so a session's cost does not leave the cached part out", () => {
    const { models } = manifest.modelCatalog.providers.konduit;
    expect(models.filter((model) => model.cost.cacheRead === 0 && model.cost.input > 0).map((model) => model.id)).toEqual([]);
  });
});

describe("buildKonduitProvider", () => {
  it("serves the manifest's models over konduit's OpenAI-compatible base URL", () => {
    const provider = buildKonduitProvider();
    expect(provider.baseUrl).toBe(KONDUIT_BASE_URL);
    expect(KONDUIT_BASE_URL).toBe("https://api.konduit.eu/v1");
    expect(provider.api).toBe("openai-completions");
    expect(provider.models.map((model) => model.id)).toEqual(
      manifest.modelCatalog.providers.konduit.models.map((model) => model.id),
    );
  });

  it("returns a fresh copy each time, so a caller mutating one does not edit the manifest", () => {
    const first = buildKonduitProvider();
    const second = buildKonduitProvider();
    expect(first.models).not.toBe(second.models);
    expect(first.models).toEqual(second.models);
  });
});

describe("resolveKonduitRuntimeModel", () => {
  const defaultModel = manifest.modelCatalog.providers.konduit.defaultModel;

  it("resolves a listed model into a model OpenClaw can route", () => {
    const model = resolveKonduitRuntimeModel({ modelId: defaultModel });
    const listed = manifest.modelCatalog.providers.konduit.models.find((entry) => entry.id === defaultModel)!;
    expect(model).toMatchObject({
      id: defaultModel,
      provider: PROVIDER_ID,
      api: "openai-completions",
      baseUrl: KONDUIT_BASE_URL,
      contextWindow: listed.contextWindow,
      maxTokens: listed.maxTokens,
    });
  });

  it("declines a model konduit does not serve", () => {
    expect(resolveKonduitRuntimeModel({ modelId: "scaleway/not-a-deployment" })).toBeUndefined();
  });

  it("routes through a baseUrl the user configured, never the manifest's", () => {
    const model = resolveKonduitRuntimeModel({ modelId: defaultModel, baseUrl: "https://gateway.example/v1" });
    expect(model?.baseUrl).toBe("https://gateway.example/v1");
  });

  it("matches a model id the way OpenClaw compares them, ignoring case and padding", () => {
    expect(resolveKonduitRuntimeModel({ modelId: `  ${defaultModel.toUpperCase()}  ` })?.id).toBe(defaultModel);
  });
});

describe("projectKonduitLiveModels", () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: "scaleway/brand-new-11b",
    display_name: "Brand New 11B",
    modality: "chat",
    context_window: 64000,
    max_output_tokens: 8192,
    reasoning: false,
    capabilities: { streaming: true, tools: true, json_mode: true },
    pricing: { currency: "EUR", unit: "micro_eur_per_million_tokens", input: 200000, output: 400000 },
    deployment: { status: "active" },
    ...overrides,
  });

  it("carries konduit's own metadata into the catalog, not OpenClaw's guesses", () => {
    const [model] = projectKonduitLiveModels([row()], []);
    expect(model).toMatchObject({
      id: "scaleway/brand-new-11b",
      name: "Brand New 11B",
      contextWindow: 64000,
      maxTokens: 8192,
      cost: { input: 0.2, output: 0.4, cacheRead: 0.2, cacheWrite: 0 },
      compat: { supportsUsageInStreaming: true, supportsTools: true, maxTokensField: "max_tokens" },
    });
  });

  it("leaves out a deployment that does not serve chat, so an embedding model stays out of the model picker", () => {
    const models = projectKonduitLiveModels([row({ id: "scaleway/bge-multilingual-gemma2", modality: "embedding" })], []);
    expect(models).toEqual([]);
  });

  it("keeps a deprecated deployment and leaves out a retired one", () => {
    const models = projectKonduitLiveModels(
      [
        row({ id: "scaleway/winding-down", deployment: { status: "deprecated" } }),
        row({ id: "scaleway/switched-off", deployment: { status: "retired" } }),
      ],
      [],
    );
    expect(models.map((model) => model.id)).toEqual(["scaleway/winding-down"]);
  });

  it("keeps the manifest's entry for a row it cannot read, rather than dropping the model", () => {
    const fallback = buildKonduitProvider().models;
    const known = fallback.find((model) => model.id === "scaleway/gpt-oss-120b")!;
    const models = projectKonduitLiveModels(
      [row({ id: "scaleway/gpt-oss-120b", pricing: { currency: "EUR", unit: "eur_per_token", input: 1, output: 2 } })],
      fallback,
    );
    expect(models).toEqual([known]);
  });

  it("falls back to the manifest when konduit answers nothing this plugin can read", () => {
    const fallback = buildKonduitProvider().models;
    expect(projectKonduitLiveModels([{ nonsense: true }], fallback)).toEqual(fallback);
  });

  it("lists a live deployment as image-capable once konduit's catalog says it sees", () => {
    const [model] = projectKonduitLiveModels(
      [row({ id: "scaleway/brand-new-vl", capabilities: { streaming: true, tools: true, json_mode: true, vision: true } })],
      [],
    );
    expect(model).toMatchObject({ id: "scaleway/brand-new-vl", input: ["text", "image"] });
  });
});

describe("konduitLiveModelDiscovery", () => {
  it("reads the rows konduit answers with konduit's own projection", () => {
    const models = konduitLiveModelDiscovery.projectRows(
      [
        {
          id: "scaleway/brand-new-11b",
          display_name: "Brand New 11B",
          modality: "chat",
          context_window: 64000,
          max_output_tokens: 8192,
          capabilities: { streaming: true, tools: false, json_mode: true },
          pricing: { currency: "EUR", unit: "micro_eur_per_million_tokens", input: 200000, output: 400000 },
          deployment: { status: "active" },
        },
      ],
      { baseUrl: KONDUIT_BASE_URL, models: [] },
    );
    expect(models).toEqual([
      expect.objectContaining({ id: "scaleway/brand-new-11b", contextWindow: 64000, maxTokens: 8192 }),
    ]);
  });

  it("takes a listed model's capabilities, limits and price from konduit, not from the manifest", () => {
    const fallback = buildKonduitProvider();
    const listed = fallback.models.find((model) => model.input?.length === 1)!;
    const [model] = konduitLiveModelDiscovery.projectRows(
      [
        {
          id: listed.id,
          display_name: "Renamed upstream",
          modality: "chat",
          context_window: 999_999,
          max_output_tokens: 12_345,
          reasoning: !listed.reasoning,
          capabilities: { streaming: true, tools: true, json_mode: true, vision: true },
          pricing: { currency: "EUR", unit: "micro_eur_per_million_tokens", input: 1_000_000, output: 3_000_000 },
          deployment: { status: "active" },
        },
      ],
      fallback,
    );
    expect(model).toMatchObject({
      id: listed.id,
      name: "Renamed upstream",
      input: ["text", "image"],
      contextWindow: 999_999,
      maxTokens: 12_345,
      reasoning: !listed.reasoning,
      cost: { input: 1, output: 3, cacheRead: 1, cacheWrite: 0 },
    });
  });

  it("hands back the catalog OpenClaw would have used when konduit answers nothing readable", () => {
    const fallback = buildKonduitProvider();
    expect(konduitLiveModelDiscovery.projectRows([{ nonsense: true }], fallback)).toEqual(fallback.models);
  });
});
