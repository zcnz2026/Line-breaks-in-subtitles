import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readVault, writeVault } from "../server/secret-store.mjs";
import { summarizeRun } from "../src/linebreak/ai-breaker";
import { createSubtitleMeasurer } from "../src/linebreak/measurer";
import { resolveLineBreakSpec } from "../src/linebreak/presets";
import { updateLineBreakScreenText } from "../src/ui/linebreak-runner";
import {
  notifyProgressChanged,
  notifyStateChanged,
  store,
  subscribeProgress,
  subscribeState,
} from "../src/ui/state";

describe("Workbench UI Smoothness & Main-Process Non-Blocking Architecture", () => {
  it("caches decrypted DPAPI/file vault in memory so repeated readVault() calls take <20ms instead of spawning PowerShell", () => {
    const prevDir = process.env.WORKBENCH_USER_DATA_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-vault-perf-"));
    process.env.WORKBENCH_USER_DATA_DIR = tmpDir;

    try {
      writeVault({ geminiKeys: ["AIzaSyTestKey1234567890abcdef"], customApiKeys: ["sk-local-test"] });

      // Warm cache check: 50 consecutive readVault() calls (simulating opening dialogs, switching models, batch start)
      const t0 = performance.now();
      for (let i = 0; i < 50; i += 1) {
        const v = readVault();
        expect(v.geminiKeys).toEqual(["AIzaSyTestKey1234567890abcdef"]);
        // Mutating returned object must never corrupt cached vault
        v.geminiKeys?.push("mutated");
      }
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(50);
    } finally {
      if (prevDir === undefined) delete process.env.WORKBENCH_USER_DATA_DIR;
      else process.env.WORKBENCH_USER_DATA_DIR = prevDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates high-frequency notifyProgressChanged updates from full-table subscribeState renders", () => {
    let fullRenderCount = 0;
    const receivedBatchIds: string[] = [];

    const unsubFull = subscribeState(() => {
      fullRenderCount += 1;
    });
    const unsubProg = subscribeProgress((payload) => {
      receivedBatchIds.push(...payload.batchItemIds);
    });

    try {
      notifyProgressChanged("item_es");
      notifyProgressChanged("item_id");
      expect(fullRenderCount).toBe(0);
      expect(receivedBatchIds).toEqual(["item_es", "item_id"]);

      notifyStateChanged();
      expect(fullRenderCount).toBe(1);
    } finally {
      unsubFull();
      unsubProg();
    }
  });

  it("supports in-place manual screen text editing (skipNotify=true) without triggering full-table teardown", () => {
    const spec = resolveLineBreakSpec("es");
    const measurer = createSubtitleMeasurer(spec);
    store.lineBreak.run = summarizeRun("TestSheet", spec, [
      {
        sourceRowIndex: 0,
        category: "needs_break",
        status: "broken_same_screen",
        usedAi: true,
        screens: [
          measurer.analyzeScreen(
            "En marzo de 2025, me eligieron@como líder de la iglesia local.",
          ),
        ],
        reason: "AI",
        reviewNote: "",
      },
    ]);

    let fullRenderCount = 0;
    const unsub = subscribeState(() => {
      fullRenderCount += 1;
    });

    try {
      updateLineBreakScreenText(
        0,
        0,
        "En marzo de 2025,@me eligieron como líder de la iglesia local.",
        true,
      );
      expect(fullRenderCount).toBe(0);
      expect(store.lineBreak.run?.results[0]?.manuallyEdited).toBe(true);
      expect(store.lineBreak.run?.results[0]?.screens[0]?.text).toBe(
        "En marzo de 2025,@me eligieron como líder de la iglesia local.",
      );
    } finally {
      unsub();
      store.lineBreak.run = null;
    }
  });
});
