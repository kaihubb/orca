import type { WebglAddon } from '@xterm/addon-webgl'
import type { ManagedPane, ManagedPaneInternal } from '../pane-manager-types'
import { isManagedPaneDisplayNone } from '../terminal-fit/pane-display-visibility'
import { safeFit } from '../terminal-fit/pane-fit'
import { deferTerminalGeometryMutationDuringRebuild } from '../terminal-scroll/terminal-scroll-intent-rebuild'
import { restoreReleasedPaneWebglCanvas } from './terminal-canvas-dpr-repair'
import {
  canReleaseHiddenWorktreeWebglBacking,
  subscribeHiddenWorktreeSurfaceReleasable
} from './hidden-worktree-webgl-budget'
import { paintReplacementCanvasNow, presentEmptiedCanvas } from './terminal-render-pause-release'
import { createHiddenWebglReleaseHooks } from './terminal-webgl-atlas-shrink'
import { releaseWebglCanvasBackingWhileHidden } from './terminal-webgl-hidden-canvas-release'
import {
  isPaneHoldingSynchronizedFrame,
  isTerminalHoldingSynchronizedFrame
} from './terminal-webgl-sync-frame-scan'

const SYNC_DEFER_RECHECK_MS = 100
const SYNC_DEFER_CAP_MS = 10_000

const panesPendingWebglRefit = new WeakSet<ManagedPane['terminal']>()
const pendingWebglSyncRetry = new WeakMap<ManagedPane['terminal'], () => void>()
const paneReadinessListeners = new WeakMap<ManagedPane['terminal'], Set<() => void>>()
const panesFittedVisiblyOnDom = new WeakSet<ManagedPane['terminal']>()
const panesRetainingDomUntilHidden = new WeakSet<ManagedPane['terminal']>()
const panesNeedingPostWebglRecovery = new WeakSet<ManagedPane['terminal']>()

export const isPanePendingWebglRefit = (pane: Pick<ManagedPane, 'terminal'>): boolean =>
  panesPendingWebglRefit.has(pane.terminal)

export const isPaneRetainingDomUntilHidden = (pane: Pick<ManagedPane, 'terminal'>): boolean =>
  panesRetainingDomUntilHidden.has(pane.terminal)

export function markPaneNeedsPostWebglRecovery(
  terminal: ManagedPane['terminal'],
  needed: boolean
): void {
  if (needed) {
    panesNeedingPostWebglRecovery.add(terminal)
  } else {
    panesNeedingPostWebglRecovery.delete(terminal)
  }
}

export function noteVisibleDomFitWhileAwaitingWebgl(pane: ManagedPaneInternal): void {
  if (!pane.webglAttachmentDeferred && !isManagedPaneDisplayNone(pane)) {
    panesFittedVisiblyOnDom.add(pane.terminal)
  }
}

export function shouldRetainDomUntilHiddenSwitch(pane: ManagedPaneInternal): boolean {
  return (
    panesFittedVisiblyOnDom.has(pane.terminal) &&
    !panesNeedingPostWebglRecovery.has(pane.terminal) &&
    !pane.webglAttachmentDeferred &&
    !isManagedPaneDisplayNone(pane)
  )
}

export function markPaneRetainingDomUntilHidden(pane: ManagedPaneInternal): void {
  panesRetainingDomUntilHidden.add(pane.terminal)
}

export function clearPaneDomRetention(terminal: ManagedPane['terminal']): void {
  panesRetainingDomUntilHidden.delete(terminal)
  panesFittedVisiblyOnDom.delete(terminal)
}

export function subscribePaneWebglReadiness(
  pane: Pick<ManagedPane, 'terminal'>,
  listener: () => void
): () => void {
  const listeners = paneReadinessListeners.get(pane.terminal) ?? new Set<() => void>()
  listeners.add(listener)
  paneReadinessListeners.set(pane.terminal, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && paneReadinessListeners.get(pane.terminal) === listeners) {
      paneReadinessListeners.delete(pane.terminal)
    }
  }
}

export function notifyPaneWebglReadiness(terminal: ManagedPane['terminal']): void {
  const listeners = paneReadinessListeners.get(terminal)
  if (!listeners) {
    return
  }
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch {}
  }
}

export function cancelPendingWebglSyncState(pane: ManagedPaneInternal): void {
  const cancel = pendingWebglSyncRetry.get(pane.terminal)
  if (cancel) {
    pendingWebglSyncRetry.delete(pane.terminal)
    cancel()
  }
  panesPendingWebglRefit.delete(pane.terminal)
}

export function deferAcrossSynchronizedFrame(
  pane: ManagedPaneInternal,
  action: () => void,
  onCapWithoutParser?: () => void
): void {
  const previous = pendingWebglSyncRetry.get(pane.terminal)
  if (previous) {
    pendingWebglSyncRetry.delete(pane.terminal)
    previous()
  }
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let parseSub: { dispose: () => void } | null = null

  const cleanup = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    try {
      parseSub?.dispose()
    } catch {}
    parseSub = null
    if (pendingWebglSyncRetry.get(pane.terminal) === cleanup) {
      pendingWebglSyncRetry.delete(pane.terminal)
    }
  }

  const attempt = (): void => {
    if (disposed) {
      return
    }
    if (!isTerminalHoldingSynchronizedFrame(pane)) {
      cleanup()
      action()
      return
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now - startedAt >= SYNC_DEFER_CAP_MS) {
      // Stop periodic polling after the cap; keep passive onWriteParsed armed so long sync frames still finish cleanly when closed.
      if (!parseSub) {
        cleanup()
        onCapWithoutParser?.()
      }
      return
    }
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null
        attempt()
      }, SYNC_DEFER_RECHECK_MS)
    }
  }

  pendingWebglSyncRetry.set(pane.terminal, cleanup)
  if (typeof pane.terminal.onWriteParsed === 'function') {
    try {
      parseSub = pane.terminal.onWriteParsed(() => attempt())
    } catch {}
  }
  timer = setTimeout(() => {
    timer = null
    attempt()
  }, SYNC_DEFER_RECHECK_MS)
}

function runLateWebglRefit(pane: ManagedPaneInternal): void {
  if (!pane.webglAddon || pane.webglAttachmentDeferred) {
    panesPendingWebglRefit.delete(pane.terminal)
    notifyPaneWebglReadiness(pane.terminal)
    return
  }
  if (
    deferTerminalGeometryMutationDuringRebuild(pane.terminal, 'webgl-late-refit', () =>
      runLateWebglRefit(pane)
    )
  ) {
    // Keep panesPendingWebglRefit armed until the guarded refit runs after structural rebuild.
    return
  }
  if (isTerminalHoldingSynchronizedFrame(pane)) {
    deferAcrossSynchronizedFrame(
      pane,
      () => runLateWebglRefit(pane),
      () => {
        panesPendingWebglRefit.delete(pane.terminal)
        notifyPaneWebglReadiness(pane.terminal)
      }
    )
    return
  }
  panesPendingWebglRefit.delete(pane.terminal)
  try {
    if (safeFit(pane) && pane.webglAddon) {
      // Resizing clears the WebGL canvas backing store; repaint synchronously so the pane never blanks.
      if (!presentEmptiedCanvas(pane.terminal) && !paintReplacementCanvasNow(pane.terminal)) {
        pane.terminal.refresh(0, pane.terminal.rows - 1)
      }
    }
  } catch {}
  notifyPaneWebglReadiness(pane.terminal)
}

/** Refit on the next frame after late WebGL attach, deferring across active DEC 2026 frames and rebuilds. */
export function scheduleLateWebglRefit(
  pane: ManagedPaneInternal,
  cancelPendingRefresh: (target: ManagedPaneInternal) => void
): void {
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    return
  }
  cancelPendingRefresh(pane)
  panesPendingWebglRefit.add(pane.terminal)
  pane.pendingWebglRefreshRafId = globalThis.requestAnimationFrame(() => {
    pane.pendingWebglRefreshRafId = null
    runLateWebglRefit(pane)
  })
}

/** Attach WebGL and schedule its refit, deferring both across active DEC 2026 synchronized frames. */
export function attachLateWebglAcrossSyncFrames(args: {
  pane: ManagedPaneInternal
  canAttach: (pane: ManagedPaneInternal) => boolean
  markAwaiting: (pane: ManagedPaneInternal) => void
  clearAwaiting: (pane: ManagedPaneInternal) => void
  attachNow: (pane: ManagedPaneInternal) => void
  onAttached: (pane: ManagedPaneInternal) => void
  cancelPendingRefresh: (pane: ManagedPaneInternal) => void
}): void {
  const { pane, canAttach, markAwaiting, clearAwaiting, attachNow, onAttached } = args
  if (isTerminalHoldingSynchronizedFrame(pane)) {
    if (canAttach(pane)) {
      markAwaiting(pane)
      deferAcrossSynchronizedFrame(
        pane,
        () => {
          if (canAttach(pane)) {
            attachLateWebglAcrossSyncFrames(args)
          } else {
            clearAwaiting(pane)
          }
        },
        () => clearAwaiting(pane)
      )
    } else {
      clearAwaiting(pane)
    }
    return
  }
  attachNow(pane)
  if (pane.webglAddon) {
    // Paint the unpaused replacement canvas before yielding to rAF so a DEC 2026 frame opened before rAF cannot hold it blank.
    paintReplacementCanvasNow(pane.terminal)
    onAttached(pane)
    // Mark late refit pending before notifying readiness so post-WebGL fit recovery waits for the WebGL refit instead of evaluating DOM metrics.
    scheduleLateWebglRefit(pane, args.cancelPendingRefresh)
    notifyPaneWebglReadiness(pane.terminal)
  }
}

/** Handles lazy WebGL addon load completion across all waiting panes. */
export function drainAwaitingWebglPanesOnLoaded(
  panesAwaitingWebglAddon: Map<ManagedPane['terminal'], ManagedPaneInternal>,
  attachDeferred: (pane: ManagedPaneInternal) => void
): void {
  // Snapshot entries because sync-deferred panes stay in the Map; visible cold DOM panes retain DOM until a safe hidden switch to avoid column jumps.
  for (const pane of Array.from(panesAwaitingWebglAddon.values())) {
    if (shouldRetainDomUntilHiddenSwitch(pane)) {
      markPaneRetainingDomUntilHidden(pane)
      panesAwaitingWebglAddon.delete(pane.terminal)
      notifyPaneWebglReadiness(pane.terminal)
      continue
    }
    attachDeferred(pane)
  }
}

/** Handles lazy WebGL addon load failure across all waiting panes. */
export function drainAwaitingWebglPanesOnFailed(
  panesAwaitingWebglAddon: Map<ManagedPane['terminal'], ManagedPaneInternal>
): void {
  const failed = Array.from(panesAwaitingWebglAddon.values())
  panesAwaitingWebglAddon.clear()
  for (const pane of failed) {
    pane.webglAttachFailedSinceRecovery = true
    notifyPaneWebglReadiness(pane.terminal)
  }
}

/** Wires hidden canvas backing release for a newly attached WebGL canvas. */
export function attachWebglHiddenBackingRelease(
  pane: ManagedPaneInternal,
  addon: WebglAddon,
  canvas: HTMLCanvasElement
): void {
  // Why: active and prewarmed hidden worktrees keep their backing; other hidden ones release GPU surfaces after 30s.
  releaseWebglCanvasBackingWhileHidden(
    canvas,
    () => {
      const hiddenSurface = pane.container.closest('[data-worktree-surface-hidden]')
      return hiddenSurface === null || canReleaseHiddenWorktreeWebglBacking(hiddenSurface)
    },
    (devicePixelSize) => restoreReleasedPaneWebglCanvas(pane, devicePixelSize),
    {
      ...createHiddenWebglReleaseHooks(addon),
      isSynchronizedFrameActive: () => isPaneHoldingSynchronizedFrame(pane)
    },
    pane.terminal,
    (onReleasable) => {
      const hiddenSurface = pane.container.closest('[data-worktree-surface-hidden]')
      return hiddenSurface
        ? subscribeHiddenWorktreeSurfaceReleasable(hiddenSurface, onReleasable)
        : null
    }
  )
}
