export function readVault(): Record<string, unknown> & {
  geminiKeys?: string[];
  customApiKeys?: string[];
  oauthClient?: {
    clientId: string;
    clientSecret: string;
    authUri: string;
    tokenUri: string;
  };
  oauthTokens?: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    email?: string;
  };
};

export function writeVault(dataObj: Record<string, unknown>): void;
export function maskSecret(s: string): string;
