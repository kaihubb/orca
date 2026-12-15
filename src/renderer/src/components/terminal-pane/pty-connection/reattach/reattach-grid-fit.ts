import type { ManagedPane } from '@/lib/pane-manager/pane-manager-types'
import { isRemoteRuntimePtyId } from '../../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { safeFitAndThen } from '@/lib/pane-manager/terminal-fit/pane-fit'
import { getFitOverrideForPty } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import {
  isPaneAwaitingWebglAddon,
  isPanePendingWebglRefit
} from '@/lib/pane-manager/terminal-rendering/pane-webgl-renderer'
import { watchPostWebglFitRecovery } from '../deferred-webgl-connect-wait'
import { resolvePositiveTerminalDimensions } from '../../snapshots/terminal-snapshot-replay-paint'

import type { ReattachPayloadContext } from './reattach-payload-context'
import type { ReattachPayloadSession } from './reattach-payload-session'

/** Resize xterm to capture geometry before replay while suppressing PTY resize forwarding (#7279). */
export function resizeTerminalForStructuralReplay(
  session: Pick<ReattachPayloadSession, 'pane' | 'suppressStructuralReplayPtyResize'>,
  cols: number,
  rows: number
): void {
  if (session.pane.terminal.cols === cols && session.pane.terminal.rows === rows) {
    return
  }
  session.suppressStructuralReplayPtyResize = true
  try {
    session.pane.terminal.resize(cols, rows)
  } finally {
    session.suppressStructuralReplayPtyResize = false
  }
}

/** Records a too-wide alt frame the reattach replay omitted, keyed by its capture width. */
export function noteReattachAltFrameSkip(
  ctx: ReattachPayloadContext,
  skip: boolean,
  captureCols: number | undefined
): boolean {
  if (skip) {
    ctx.skippedAltFrameCaptureCols = captureCols ?? null
  }
  return skip
}

// Module-level helper avoids capturing ReattachPayloadContext (connectResult/snapshot) in the deferred fit WeakMap.
function createDeferredReattachContinuation(
  session: ReattachPayloadSession,
  gridPush: { shouldContinue: () => boolean; continuation: () => void },
  skippedAltFrameCaptureCols: number | null,
  reattachGeneration: number | undefined
): () => void {
  return () => {
    gridPush.continuation()
    if (!gridPush.shouldContinue() || skippedAltFrameCaptureCols === null) {
      return
    }
    // Why: a fit that lands back on the capture grid sends only a same-size SIGWINCH, which apps like OpenTUI ignore; the model still holds the omitted frame.
    if (skippedAltFrameCaptureCols === session.pane.terminal.cols) {
      session.markHiddenOutputRestoreNeeded()
      return
    }
    // A provisional DOM fit before late WebGL attach can miss the capture width; retain it until final WebGL fit lands.
    if (isPaneAwaitingWebglAddon(session.pane) || isPanePendingWebglRefit(session.pane)) {
      watchPostWebglFitRecovery(session, {
        isStillCurrent: () =>
          gridPush.shouldContinue() &&
          (reattachGeneration === undefined ||
            session.authoritativeReattachGeneration === reattachGeneration),
        shouldRecover: ({ cols }) => cols === skippedAltFrameCaptureCols,
        recover: () => session.markHiddenOutputRestoreNeeded()
      })
    }
  }
}

function resolvePaintedSnapshotDimensions(
  ctx: ReattachPayloadContext
): { cols: number; rows: number } | null {
  if (!ctx.reattachPayloadApplied || ctx.skippedAltFrameCaptureCols !== null) {
    return null
  }
  if (ctx.connectResult?.snapshot) {
    return resolvePositiveTerminalDimensions(
      ctx.connectResult.snapshotCols,
      ctx.connectResult.snapshotRows
    )
  }
  if (ctx.revealFollowsTerminalPark && ctx.prefetchedParkModelSnapshot) {
    return resolvePositiveTerminalDimensions(
      ctx.prefetchedParkModelSnapshot.cols,
      ctx.prefetchedParkModelSnapshot.rows
    )
  }
  return null
}

/** Fits a reattached pane and pushes the resulting grid to its PTY. */
export async function fitReattachedPaneToGrid(
  session: ReattachPayloadSession,
  ctx: ReattachPayloadContext
): Promise<void> {
  const paintedSnapshotDimensions = resolvePaintedSnapshotDimensions(ctx)
  // Release multi-hundred-KB snapshot/replay buffers once painted so nothing downstream can pin them.
  ctx.connectResult = null
  ctx.prefetchedParkModelSnapshot = null
  if (!ctx.isCurrentReattachPayload()) {
    return
  }
  const reattachPtyId = session.transport.getPtyId()
  if (!reattachPtyId) {
    return
  }
  const fitOverride = getFitOverrideForPty(reattachPtyId)
  if (fitOverride) {
    // Capture-size replay may have resized xterm locally; restore the owner grid locally without forwarding PTY resize.
    resizeTerminalForStructuralReplay(session, fitOverride.cols, fitOverride.rows)
    if (ctx.isCurrentReattachPayload() && !isRemoteRuntimePtyId(reattachPtyId)) {
      window.api.pty.signal(reattachPtyId, 'SIGWINCH')
    }
    return
  }
  const gridPush = session.createReattachGridPush(ctx.attemptGeneration, reattachPtyId, {
    paintedSnapshotDimensions
  })
  const continuation = createDeferredReattachContinuation(
    session,
    gridPush,
    ctx.skippedAltFrameCaptureCols,
    ctx.reattachGeneration
  )
  const fit = safeFitAndThen(session.pane, 'reattach-pty-resize', continuation, {
    shouldContinue: gridPush.shouldContinue,
    retryIfUnmeasurable: true,
    // Hidden floating panels must defer grid push through reveal or leave the PTY pinned at replay geometry.
    deferIfHidden: true
  })
  session.pendingReattachFit = fit
  try {
    // Verify applied size in the continuation reached by both immediate and reveal-deferred fits.
    await fit.completion
  } finally {
    if (session.pendingReattachFit === fit) {
      session.pendingReattachFit = null
    }
  }
}

/** ConPTY blanking covers the visible destination even when history uses a shorter grid. */
export function readColdRestoreDestinationRows(pane: ManagedPane): number {
  const rows = pane.terminal.rows
  try {
    const proposedRows = pane.fitAddon.proposeDimensions()?.rows
    if (proposedRows !== undefined && Number.isFinite(proposedRows)) {
      return Math.max(rows, proposedRows)
    }
  } catch {
    // Keep the current grid when the pane cannot be measured.
  }
  return rows
}
