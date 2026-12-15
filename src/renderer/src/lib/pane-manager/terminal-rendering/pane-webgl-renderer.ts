import type { WebglAddon } from '@xterm/addon-webgl'
import type { ManagedPane, ManagedPaneInternal } from '../pane-manager-types'
import { recordTerminalWebglDiagnostic } from '../../../../../shared/terminal/diagnostics/terminal-webgl-diagnostics'
import { getLivePaneCensus } from '../pane-manager-registry'
import {
  getTerminalWebglAutoDecision,
  resetTerminalWebglAutoDecision
} from './terminal-webgl-auto-policy'
import { safeFitAndThen } from '../terminal-fit/pane-fit'
import { setPaneFitWebglAttachHook } from '../terminal-fit/pane-fit-webgl-attach-signal'
import {
  observePaneWindowsWebglContextRestored,
  recordPaneWebglContextLoss
} from './pane-webgl-context-loss-policy'
import { presentPaneViewport } from './pane-viewport-present'
import { presentEmptiedCanvas } from './terminal-render-pause-release'
import { getXtermWebglCanvas, releaseXtermWebglContext } from './terminal-webgl-atlas-shrink'
import { stopReleasingWebglCanvasBacking } from './terminal-webgl-hidden-canvas-release'
import {
  attachLateWebglAcrossSyncFrames,
  attachWebglHiddenBackingRelease,
  cancelPendingWebglSyncState,
  clearPaneDomRetention,
  drainAwaitingWebglPanesOnFailed,
  drainAwaitingWebglPanesOnLoaded,
  isPanePendingWebglRefit,
  isPaneRetainingDomUntilHidden,
  noteVisibleDomFitWhileAwaitingWebgl,
  notifyPaneWebglReadiness,
  subscribePaneWebglReadiness
} from './pane-webgl-sync-deferral'

import {
  getTerminalWebglAddonConstructor,
  primeTerminalWebglAddon,
  rearmTerminalWebglAddonLoad,
  setTerminalWebglAddonLoadHandlers
} from './terminal-webgl-addon-loader'
import { watchTerminalSymbolsFontLoad } from './terminal-symbols-font'
import {
  handleTerminalWebglAtlasPage,
  noteTerminalWebglAtlasChange,
  trackTerminalWebglAtlasPane,
  untrackTerminalWebglAtlasPane
} from './terminal-webgl-atlas-memory-rebuild'
import { requestAtlasChangeIntegrityCheck } from './terminal-webgl-atlas-change-hints'
import { verifyPaneWebglAtlasIntegrity } from './terminal-webgl-atlas-integrity'
import {
  detachHiddenDomRenderer,
  isPaneHiddenDomPreserved,
  setPaneHiddenDomPreserved
} from './terminal-hidden-dom-renderer'

export const ENABLE_WEBGL_RENDERER = true
let suggestedRendererType: 'dom' | undefined
// Latch attach failures per pane to avoid repeated canvas/getContext allocation and stack warnings on title changes. Retry on rendering resume/GPU settings recovery; a global latch would strand unrelated panes on DOM.

type XtermWebglAddonInternals = {
  _renderer?: {
    _gl?: {
      getExtension(name: 'WEBGL_lose_context'): WEBGL_lose_context | null
      isContextLost?: () => boolean
    }
    _canvas?: HTMLCanvasElement
  }
}

const panesAwaitingWebglAddon = new Map<ManagedPane['terminal'], ManagedPaneInternal>()

export const isPaneAwaitingWebglAddon = (pane: Pick<ManagedPane, 'terminal'>): boolean =>
  panesAwaitingWebglAddon.has(pane.terminal)

export { isPanePendingWebglRefit, subscribePaneWebglReadiness }

setTerminalWebglAddonLoadHandlers({
  onLoaded: () =>
    drainAwaitingWebglPanesOnLoaded(panesAwaitingWebglAddon, (pane) =>
      attachWebglAndRefit(pane, 'webgl-deferred-attach')
    ),
  onFailed: () => drainAwaitingWebglPanesOnFailed(panesAwaitingWebglAddon)
})

export function resetTerminalWebglSuggestion(): void {
  // GPU settings changes let auto retry after failure; pane-iterating callers clear per-pane latches.
  suggestedRendererType = undefined
  // Rearm failed addon loading at the same recovery boundary or panes stay on DOM.
  rearmTerminalWebglAddonLoad()
  resetTerminalWebglAutoDecision()
}

export function clearTerminalWebglAttachBackoff(pane: ManagedPaneInternal): void {
  pane.webglAttachFailedSinceRecovery = false
}

export function shouldUseTerminalWebgl(pane: ManagedPaneInternal): boolean {
  if (pane.terminalGpuAcceleration === 'on') {
    return true
  }
  if (pane.terminalGpuAcceleration !== 'auto' || suggestedRendererType === 'dom') {
    return false
  }
  return getTerminalWebglAutoDecision().allowWebgl
}

function refreshTerminalAfterWebglAttach(pane: ManagedPaneInternal): void {
  try {
    // New WebGL canvases are empty; repaint immediately so resume/reparent/settings do not look frozen until output.
    if (!presentEmptiedCanvas(pane.terminal)) {
      pane.terminal.refresh(0, pane.terminal.rows - 1)
    }
  } catch {}
}

export function cancelPendingWebglRefresh(pane: ManagedPaneInternal): void {
  cancelPendingWebglSyncState(pane)
  if (pane.pendingWebglRefreshRafId == null) {
    return
  }
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(pane.pendingWebglRefreshRafId)
  }
  pane.pendingWebglRefreshRafId = null
}

export function isPaneWebglContextLost(pane: ManagedPaneInternal): boolean {
  try {
    const renderer = (pane.webglAddon as unknown as XtermWebglAddonInternals | null)?._renderer
    return renderer?._gl?.isContextLost?.() === true
  } catch {
    return true
  }
}

export function disposeWebgl(
  pane: ManagedPaneInternal,
  options?: {
    refreshDimensions?: boolean
    detachDomRenderer?: boolean
    preserveReadinessWaiters?: boolean
  }
): void {
  cancelPendingWebglRefresh(pane)
  clearPaneDomRetention(pane.terminal)
  const wasAwaiting = panesAwaitingWebglAddon.delete(pane.terminal)
  if (wasAwaiting && !options?.preserveReadinessWaiters) {
    notifyPaneWebglReadiness(pane.terminal)
  }
  untrackTerminalWebglAtlasPane(pane)
  const hadWebgl = Boolean(pane.webglAddon)
  if (pane.webglAddon) {
    setPaneHiddenDomPreserved(pane, false)
    releaseXtermWebglContext(pane.webglAddon, stopReleasingWebglCanvasBacking)
    try {
      pane.webglAddon.dispose()
    } catch {}
    pane.webglAddon = null
  }
  if (pane.webglAttachmentDeferred) {
    const shouldDetach =
      options?.detachDomRenderer === true ||
      (options?.detachDomRenderer !== false && (hadWebgl || !isPaneHiddenDomPreserved(pane)))
    if (shouldDetach) {
      setPaneHiddenDomPreserved(pane, false)
      detachHiddenDomRenderer(pane.terminal)
    }
    return
  }
  if (!hadWebgl || !options?.refreshDimensions) {
    return
  }
  // Refit after teardown because DOM/WebGL cell metrics differ; otherwise Linux scrollbars desync and reflow jitters.
  pane.pendingWebglRefreshRafId = requestAnimationFrame(() => {
    pane.pendingWebglRefreshRafId = null
    try {
      // Context loss can overlap snapshot parsing; refresh after replay-aware fit makes dimensions authoritative.
      safeFitAndThen(pane, 'webgl-fallback-refresh', () => {
        pane.terminal.refresh(0, pane.terminal.rows - 1)
      })
    } catch {}
  })
}

export function markComplexScriptOutput(pane: ManagedPaneInternal): void {
  pane.hasComplexScriptOutput = true
}

export function clearWebglTextureAtlas(pane: ManagedPaneInternal): void {
  if (pane.webglDisabledAfterContextLoss) {
    return
  }
  try {
    // TUI redraws can corrupt glyph atlases without context loss; clear and repaint on reveal/focus while retaining GPU rendering.
    pane.webglAddon?.clearTextureAtlas()
  } catch {}
}

export function resetWebglTextureAtlas(pane: ManagedPaneInternal): void {
  clearWebglTextureAtlas(pane)
  presentPaneViewport(pane)
}

function canAttachDeferredWebgl(pane: ManagedPaneInternal): boolean {
  return (
    ENABLE_WEBGL_RENDERER &&
    !pane.webglAddon &&
    pane.gpuRenderingEnabled &&
    !pane.webglAttachmentDeferred &&
    !pane.webglReparentReattachPending &&
    !pane.webglDisabledAfterContextLoss &&
    !pane.webglAttachFailedSinceRecovery &&
    shouldUseTerminalWebgl(pane)
  )
}

/** Pair every late attach with refit to replace DOM-measured dimensions. */
function attachWebglAndRefit(pane: ManagedPaneInternal, diagnosticKind: string): void {
  attachLateWebglAcrossSyncFrames({
    pane,
    canAttach: canAttachDeferredWebgl,
    markAwaiting: (target) => panesAwaitingWebglAddon.set(target.terminal, target),
    clearAwaiting: (target) => {
      if (panesAwaitingWebglAddon.delete(target.terminal)) {
        notifyPaneWebglReadiness(target.terminal)
      }
    },
    attachNow: (target) => attachWebgl(target, { deferReadinessNotify: true }),
    onAttached: (target) => recordTerminalWebglDiagnostic(diagnosticKind, { paneId: target.id }),
    cancelPendingRefresh: cancelPendingWebglRefresh
  })
}

export function attachWebglAfterFitIfMissing(pane: ManagedPaneInternal): void {
  if (!pane.webglAddon && isPaneAwaitingWebglAddon(pane)) {
    noteVisibleDomFitWhileAwaitingWebgl(pane)
    return
  }
  if (!isPaneRetainingDomUntilHidden(pane) && canAttachDeferredWebgl(pane)) {
    attachWebglAndRefit(pane, 'webgl-fit-attach')
  }
}

setPaneFitWebglAttachHook(attachWebglAfterFitIfMissing)

export function attachWebgl(
  pane: ManagedPaneInternal,
  options?: { deferReadinessNotify?: boolean }
): void {
  pane.webglReparentReattachPending = false
  if (
    !ENABLE_WEBGL_RENDERER ||
    !pane.gpuRenderingEnabled ||
    !shouldUseTerminalWebgl(pane) ||
    pane.webglAttachmentDeferred ||
    pane.webglDisabledAfterContextLoss ||
    pane.webglAttachFailedSinceRecovery
  ) {
    // Dispose before nulling; leaked addons paint stale frames while atlas recovery/reattach/diagnostics incorrectly treat them as DOM.
    disposeWebgl(pane, { refreshDimensions: true })
    return
  }
  disposeWebgl(pane, { preserveReadinessWaiters: true })
  // Only WebGL atlases cache glyphs drawn before the face loads; DOM panes repaint on their own.
  watchTerminalSymbolsFontLoad()
  const WebglAddonConstructor = getTerminalWebglAddonConstructor()
  if (!WebglAddonConstructor) {
    // Opening before lazy resolution parks here; the load continuation attaches, with the fit hook as backstop.
    panesAwaitingWebglAddon.set(pane.terminal, pane)
    void primeTerminalWebglAddon()
    return
  }
  let webglAddon: WebglAddon | null = null
  try {
    webglAddon = new WebglAddonConstructor()
    const addon = webglAddon
    addon.onContextLoss(() => {
      console.warn(
        '[terminal] WebGL context lost for pane',
        pane.id,
        '— falling back to DOM renderer'
      )
      // Context loss proves an atlas wipe rather than missed repaint. Record it with census counts because GPU death affects all panes and crash crumbs coalesce.
      const census = getLivePaneCensus()
      const lossesInWindow = recordPaneWebglContextLoss(pane)
      recordTerminalWebglDiagnostic('webgl-context-loss', {
        paneId: pane.id,
        lossesInWindow,
        livePanes: census.panes,
        livePaneManagers: census.managers
      })
      // Use DOM until resume/settled reveal; the shared loss window bounds unstable retries.
      pane.webglDisabledAfterContextLoss = true
      disposeWebgl(pane, { refreshDimensions: true })
    })
    addon.onAddTextureAtlasCanvas((page) => handleTerminalWebglAtlasPage(page, pane))
    addon.onChangeTextureAtlas(() => {
      noteTerminalWebglAtlasChange(pane)
      requestAtlasChangeIntegrityCheck(pane, addon)
    })
    pane.terminal.loadAddon(addon)
    pane.webglAddon = addon
    trackTerminalWebglAtlasPane(pane)
    const canvas = getXtermWebglCanvas(addon)
    if (canvas) {
      observePaneWindowsWebglContextRestored(canvas, pane, addon, (target) =>
        disposeWebgl(target, { refreshDimensions: true })
      )
      attachWebglHiddenBackingRelease(pane, addon, canvas)
    }
    refreshTerminalAfterWebglAttach(pane)
    if (!options?.deferReadinessNotify) {
      notifyPaneWebglReadiness(pane.terminal)
    }
  } catch (err) {
    if (pane.terminalGpuAcceleration === 'auto') {
      // One failed auto attach keeps new auto panes on DOM until GPU settings change.
      suggestedRendererType = 'dom'
    }
    pane.webglAttachFailedSinceRecovery = true
    console.warn('[terminal] WebGL unavailable for pane', pane.id, '— using DOM renderer:', err)
    untrackTerminalWebglAtlasPane(pane)
    releaseXtermWebglContext(webglAddon, stopReleasingWebglCanvasBacking)
    try {
      webglAddon?.dispose()
    } catch {}
    pane.webglAddon = null
    notifyPaneWebglReadiness(pane.terminal)
    return
  }
  // Outside the try: a new renderer uploads the whole shared atlas, and a failed check must not latch DOM.
  verifyPaneWebglAtlasIntegrity(pane, 'attach')
}
