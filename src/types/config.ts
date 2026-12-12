export type GeminiModelId = string;

export type GeminiKeyTier = "auto" | "paid" | "free";

export type GeminiThinkingLevel = "high" | "xhigh" | "medium" | "low";

export type AiProviderMode = "gemini_official" | "openai_compatible" | "gemini_custom_url";

export interface CustomApiConfig {
  providerMode: AiProviderMode;
  baseUrl: string;
  customModel: string;
  customBatchSize: number;
  customConcurrency: number;
}

export type KeyRotationStrategy =
  | "round_robin"
  | "free_first"
  | "paid_first"
  | "failover";

export interface FetchedGeminiModelInfo {
  id: GeminiModelId;
  label: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  source?: "preset" | "ai_studio" | "vertex";
}

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
  tokenUri: string;
  authUri: string;
}

export interface OAuthSessionInfo {
  hasClientJson: boolean;
  authorized: boolean;
  email: string;
  clientIdMasked: string;
  expiresAt: number;
}

export interface GeminiPoolConfig {
  enabled: boolean;
  model: GeminiModelId;
  reviewModel?: string;
  thinkingLevel?: GeminiThinkingLevel;
  paidUnlimited?: boolean;
  rotation: KeyRotationStrategy;
  keyCount: number;
  maskedKeys: string[];
}

export interface WorkbenchSettings {
  themeMode: "system" | "light" | "dark";
}
