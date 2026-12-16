import type http from "node:http";

export interface StartWorkbenchServerOptions {
  isDev?: boolean;
  openBrowser?: boolean;
}

export interface StartedWorkbenchServer {
  server: http.Server;
  url: string;
  port: number;
}

export function startWorkbenchServer(
  opts?: StartWorkbenchServerOptions,
): Promise<StartedWorkbenchServer>;
