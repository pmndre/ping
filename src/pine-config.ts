import { DEFAULT_HOST, DEFAULT_MODEL_ID, DEFAULT_PORT } from "./types.js";

export interface PineModelSpecEntry {
  id: string;
  contextWindow?: number;
  images?: boolean;
  reasoning?: boolean;
}

export interface PineModelsConfigOptions {
  providerName?: string;
  host?: string;
  port?: number;
  baseUrl?: string;
  modelId?: string;
  contextWindow?: number;
  images?: boolean;
  reasoning?: boolean;
  /** Optional list of models (used by on-demand scheduler mode to expose all families). */
  models?: PineModelSpecEntry[];
}

export interface PineModelsJson {
  providers: Record<
    string,
    {
      name: string;
      baseUrl: string;
      api: "openai-completions";
      apiKey: string;
      models: Array<{
        id: string;
        contextWindow: number;
        maxTokens: number;
        input: string[];
        reasoning?: boolean;
        thinkingLevelMap?: Record<string, string>;
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
        compat: {
          supportsStore: boolean;
          supportsDeveloperRole: boolean;
          supportsReasoningEffort: boolean;
          thinkingFormat?: "openai";
          maxTokensField: "max_tokens";
        };
      }>;
    }
  >;
}

const DEFAULT_THINKING_MAP: Record<string, string> = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * Build a Pine-conformant `models.json` provider snippet matching
 * `pmndre/pine/src/models.ts` (`addModelServer` / `modelEntry`).
 */
export function buildPineModelsConfig(opts: PineModelsConfigOptions = {}): PineModelsJson {
  const providerName = opts.providerName || "ping";
  const host = opts.host || DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  const baseUrl = (opts.baseUrl || `http://${host}:${port}/v1`).replace(/\/+$/, "");
  const hostPort = new URL(baseUrl).host;
  const modelId = opts.modelId || DEFAULT_MODEL_ID;
  const contextWindow = opts.contextWindow ?? 32768;
  const reasoning = opts.reasoning ?? true;
  const images = opts.images ?? false;

  const entries: PineModelSpecEntry[] =
    opts.models && opts.models.length > 0
      ? opts.models
      : [{ id: modelId, contextWindow, images, reasoning }];

  return {
    providers: {
      [providerName]: {
        name: `${providerName} (${hostPort})`,
        baseUrl,
        api: "openai-completions",
        apiKey: "none",
        models: entries.map((entry) => {
          const ctx = entry.contextWindow ?? contextWindow;
          const hasReasoning = entry.reasoning ?? reasoning;
          const hasImages = entry.images ?? images;
          return {
            id: entry.id,
            contextWindow: ctx,
            maxTokens: Math.min(8192, Math.floor(ctx / 2)),
            input: hasImages ? ["text", "image"] : ["text"],
            ...(hasReasoning ? { reasoning: true, thinkingLevelMap: { ...DEFAULT_THINKING_MAP } } : {}),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: {
              supportsStore: false,
              supportsDeveloperRole: false,
              supportsReasoningEffort: hasReasoning,
              ...(hasReasoning ? { thinkingFormat: "openai" as const } : {}),
              maxTokensField: "max_tokens",
            },
          };
        }),
      },
    },
  };
}
