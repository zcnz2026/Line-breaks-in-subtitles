import {
  applyAuthoritativeDiskLedger,
  registerTokenUsageDiskSink,
  subscribeTokenUsageLedger,
} from "../ai/token-usage-ledger";
import { hostBridge } from "../platform/bridge";
import { mountAuthDialogs } from "./auth-dialogs";
import { renderHeaderBar } from "./header-bar";
import {
  confirmPendingMultiSheetItemsInteractive,
  executeBatchLineBreakQueue,
  exportBatchItemFallbackXlsx,
  importBatchMasterFromGoogleUrl,
  importBatchMasterLocalFile,
  inspectBatchItemInPreview,
  pauseActiveLineBreakRun,
  restoreSavedBatchQueueOnBoot,
  writeConfirmedBatchItemsToGoogleSheets,
} from "./linebreak-batch-runner";
import { renderLineBreakBatchStage } from "./linebreak-batch-view";
import { renderLineBreakPanel } from "./linebreak-panel";
import { mountLineBreakRulesDialog } from "./linebreak-rules-dialog";
import {
  executeSubtitleLineBreak,
  exportLineBreakXlsx,
  importLineBreakFile,
  importLineBreakFromGoogleUrl,
  mergeScreenWithPreviousManual,
  splitScreenBelowManual,
  switchLineBreakSheet,
  syncLineBreakToGoogleSheet,
  updateLineBreakScreenText,
} from "./linebreak-runner";
import { renderLineBreakStage } from "./linebreak-stage";
import { renderQaPanel } from "./qa-panel";
import { mountQaRulesDialog } from "./qa-rules-dialog";
import {
  clearQaOriginalWorkbook,
  executeQaBatchQueue,
  executeSubtitleQaCheck,
  exportQaXlsx,
  importQaBatchMasterFromGoogleUrl,
  importQaBatchMasterLocalFile,
  importQaFromGoogleUrl,
  importQaLocalFile,
  importQaOriginalFromGoogleUrl,
  importQaOriginalLocalFile,
  inspectQaBatchItem,
  pauseActiveQaRun,
  sendCurrentLineBreakWorkbookToQa,
  setAllSafeQaFixes,
  switchQaSheet,
  syncQaToGoogleSheet,
  toggleQaIssueFix,
  writeQaBatchItemToGoogleSheet,
} from "./qa-runner-controller";
import { renderQaStage } from "./qa-stage";
import { mountSettingsDialog } from "./settings-dialog";
import { notifyStateChanged, store, subscribeState } from "./state";
import { mountUsageStatsDialog } from "./usage-stats-dialog";

const boundLightDismissDialogs = new WeakSet<HTMLDialogElement>();

export function installDialogLightDismissFallback(scope: ParentNode = document): void {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  scope.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dialog) => {
    if (boundLightDismissDialogs.has(dialog)) return;
    boundLightDismissDialogs.add(dialog);
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const isDialogContent =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (isDialogContent) return;
      dialog.close();
    });
  });
}

function escHtml(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function mountWorkbenchApp(appRoot: HTMLElement): Promise<void> {
  hostBridge.initSessionToken();
  registerTokenUsageDiskSink((delta) => hostBridge.recordTokenUsage(delta).catch(() => null));

  document.documentElement.dataset.theme =
    store.settings.themeMode === "system" ? "" : store.settings.themeMode;

  appRoot.innerHTML = `
    <div class="app-shell">
      <div id="slot-header"></div>
      <div id="slot-mobile-jump"></div>
      <div class="workbench-tabpanel-host">
        <div id="panel-main-linebreak" role="region" aria-label="字幕断行工作区">
          <div class="workbench-grid">
            <div id="slot-lb-rail"></div>
            <div id="slot-lb-stage"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const slotHeader = appRoot.querySelector<HTMLElement>("#slot-header")!;
  const slotJump = appRoot.querySelector<HTMLElement>("#slot-mobile-jump")!;
  const slotLbRail = appRoot.querySelector<HTMLElement>("#slot-lb-rail")!;
  const slotLbStage = appRoot.querySelector<HTMLElement>("#slot-lb-stage")!;

  const { openOAuthDialog, openGeminiDialog } = mountAuthDialogs(appRoot);
  const { openLineBreakRulesDialog } = mountLineBreakRulesDialog(appRoot);
  const { openQaRulesDialog } = mountQaRulesDialog(appRoot);
  const { openUsageStatsDialog } = mountUsageStatsDialog(appRoot);
  const { openSettingsDialog } = mountSettingsDialog(appRoot, {
    openOAuthDialog,
    openGeminiDialog,
    openLineBreakRulesDialog: () => openLineBreakRulesDialog(),
    openQaRulesDialog,
    openUsageStatsDialog,
  });

  installDialogLightDismissFallback(document);

  const renderAll = () => {
    renderHeaderBar(slotHeader, {
      openSettingsDialog,
      openGeminiDialog,
      openLineBreakRulesDialog: () => openLineBreakRulesDialog(),
      openUsageStatsDialog,
    });

    if (store.activeSection === "qa") {
      slotJump.innerHTML = "";
      renderQaPanel(slotLbRail, {
        onLoadGoogleSheet: () => void importQaFromGoogleUrl(),
        onImportFile: (file) => void importQaLocalFile(file),
        onSwitchSheet: switchQaSheet,
        onSendFromLineBreak: sendCurrentLineBreakWorkbookToQa,
        onLoadOriginalGoogle: () => void importQaOriginalFromGoogleUrl(),
        onImportOriginalFile: (file) => void importQaOriginalLocalFile(file),
        onClearOriginal: clearQaOriginalWorkbook,
        onRunQa: () => void executeSubtitleQaCheck(),
        onPauseQa: pauseActiveQaRun,
        onSyncGoogleSheet: () => void syncQaToGoogleSheet(),
        onExportXlsx: exportQaXlsx,
        onLoadBatchMaster: () => void importQaBatchMasterFromGoogleUrl(),
        onImportBatchMasterFile: (file) => void importQaBatchMasterLocalFile(file),
        onRunBatchAll: (autoWrite) => void executeQaBatchQueue({ autoWrite }),
        onOpenGeminiDialog: openGeminiDialog,
        onOpenQaRulesDialog: openQaRulesDialog,
      });

      renderQaStage(slotLbStage, {
        onRunQa: () => void executeSubtitleQaCheck(),
        onPauseQa: pauseActiveQaRun,
        onSyncGoogleSheet: () => void syncQaToGoogleSheet(),
        onExportXlsx: exportQaXlsx,
        onOpenQaRulesDialog: openQaRulesDialog,
        onToggleIssueFix: toggleQaIssueFix,
        onAcceptAllSafeFixes: () => setAllSafeQaFixes(true),
        onRejectAllFixes: () => setAllSafeQaFixes(false),
        onRunSingleBatchItem: (itemId) => void executeQaBatchQueue({ singleItemId: itemId }),
        onWriteSingleBatchItem: (itemId) => void writeQaBatchItemToGoogleSheet(itemId),
        onInspectBatchItem: inspectQaBatchItem,
      });

      installDialogLightDismissFallback(document);
      return;
    }

    if (store.lineBreak.workbook) {
      slotJump.innerHTML = `
        <div class="mobile-jump-bar">
          <span>已载入断行稿：${escHtml(store.lineBreak.workbook.fileName)}</span>
          <a href="#linebreak-inspector" class="version-link">跳至断行检视表 ↓</a>
        </div>
      `;
    } else {
      slotJump.innerHTML = "";
    }

    renderLineBreakPanel(slotLbRail, {
      onLoadGoogleSheet: () => void importLineBreakFromGoogleUrl(),
      onImportFile: (file) => void importLineBreakFile(file),
      onSwitchSheet: switchLineBreakSheet,
      onRunLineBreak: () => void executeSubtitleLineBreak(),
      onPauseRun: pauseActiveLineBreakRun,
      onSyncGoogleSheet: () => void syncLineBreakToGoogleSheet(),
      onExportXlsx: exportLineBreakXlsx,
      onLoadBatchMaster: () => void importBatchMasterFromGoogleUrl(),
      onImportBatchMasterFile: (file) => void importBatchMasterLocalFile(file),
      onRunBatchAll: () => void executeBatchLineBreakQueue({ autoWrite: false }),
      onRunBatchAutoWrite: () => void executeBatchLineBreakQueue({ autoWrite: true }),
      onWriteBatchAll: () => void writeConfirmedBatchItemsToGoogleSheets(),
      onOpenSettings: openSettingsDialog,
      onOpenGeminiDialog: openGeminiDialog,
      onOpenLineBreakRules: () => openLineBreakRulesDialog(),
    });

    const showBatchQueueView =
      store.lineBreak.mode === "batch" && !store.lineBreak.batchInspectingItemId;

    if (showBatchQueueView) {
      renderLineBreakBatchStage(slotLbStage, {
        onLoadBatchMaster: () => void importBatchMasterFromGoogleUrl(),
        onConfirmMultiSheets: () => void confirmPendingMultiSheetItemsInteractive(),
        onRunBatchAll: () => void executeBatchLineBreakQueue({ autoWrite: false }),
        onRunSingleItem: (itemId) => void executeBatchLineBreakQueue({ singleTargetId: itemId }),
        onPauseRun: pauseActiveLineBreakRun,
        onWriteBatchAll: () => void writeConfirmedBatchItemsToGoogleSheets(),
        onWriteSingleItem: (itemId) => void writeConfirmedBatchItemsToGoogleSheets(itemId),
        onInspectItem: (itemId) => void inspectBatchItemInPreview(itemId),
        onExportItemXlsx: exportBatchItemFallbackXlsx,
        onOpenGeminiSettings: openGeminiDialog,
      });
    } else {
      renderLineBreakStage(slotLbStage, {
        onEditScreenText: updateLineBreakScreenText,
        onSplitScreen: splitScreenBelowManual,
        onMergeScreen: mergeScreenWithPreviousManual,
        onRunSingle: () => void executeSubtitleLineBreak(),
        onResumeSingle: () => void executeSubtitleLineBreak(),
        onPauseRun: pauseActiveLineBreakRun,
        onSyncSingleGoogleSheet: () => void syncLineBreakToGoogleSheet(),
        onExportSingleXlsx: exportLineBreakXlsx,
        onOpenGeminiSettings: openGeminiDialog,
        onRunInspectingBatchItem: (itemId) =>
          void executeBatchLineBreakQueue({ singleTargetId: itemId }),
        onWriteInspectingBatchItem: (itemId) =>
          void writeConfirmedBatchItemsToGoogleSheets(itemId),
        onExportInspectingBatchXlsx: exportBatchItemFallbackXlsx,
      });
    }

    installDialogLightDismissFallback(document);
  };

  subscribeState(renderAll);
  subscribeTokenUsageLedger(() => {
    renderHeaderBar(slotHeader, {
      openSettingsDialog,
      openGeminiDialog,
      openLineBreakRulesDialog: () => openLineBreakRulesDialog(),
      openUsageStatsDialog,
    });
  });
  renderAll();
  void restoreSavedBatchQueueOnBoot();

  try {
    const [auth, gemini, customKeys, diskUsage] = await Promise.all([
      hostBridge.getAuthStatus(),
      hostBridge.getGeminiKeySummary(),
      hostBridge.getCustomApiKeySummary().catch(() => ({ count: 0, maskedKeys: [] })),
      hostBridge.getTokenUsageLedger().catch(() => null),
    ]);
    store.auth = auth;
    store.geminiSummary = gemini;
    store.customApiKeySummary = customKeys;
    if (diskUsage) {
      applyAuthoritativeDiskLedger(diskUsage);
    }
    notifyStateChanged();
  } catch {
    // Local file mode remains 100% usable even without server
  }
}
