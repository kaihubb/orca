import { isWithinTerminalViewportLimits } from '../../../../../shared/terminal/viewport/terminal-viewport'
import { getFitOverrideForPty } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import { readProposedPaneFitDimensions } from '@/lib/pane-manager/terminal-fit/pane-fit'
import { onPaneFitSucceeded } from '@/lib/pane-manager/terminal-fit/pane-fit-webgl-attach-signal'
import {
  isPaneAwaitingWebglAddon,
  isPanePendingWebglRefit,
  subscribePaneWebglReadiness
} from '@/lib/pane-manager/terminal-rendering/pane-webgl-renderer'
import { markPaneNeedsPostWebglRecovery } from '@/lib/pane-manager/terminal-rendering/pane-webgl-sync-deferral'
import {
  isTerminalWebglAddonLoadExhausted,
  primeTerminalWebglAddon,
  subscribeTerminalWebglAddonSettled
} from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import type { ConnectPanePtySession } from './connect-pane-pty-session'
import type { ReattachPayloadContext } from './reattach/reattach-payload-context'

const WEBGL_SETTLE_WAIT_MS = 250

const timedOutWebglWaitSessions = new WeakSet<ConnectPanePtySession>()
const activePostWebglRecoveryCleanup = new WeakMap<
  ConnectPanePtySession['pane']['terminal'],
  () => void
>()

/** Shared monotonic sequence for screen replacements so newer same-PTY replays supersede waiting attaches. */
export function bumpScreenReplacementSeq(
  session: Pick<ConnectPanePtySession, 'screenReplacementSeq'>
): number {
  const next =
    (typeof session.screenReplacementSeq === 'number' ? session.screenReplacementSeq : 0) + 1
  session.screenReplacementSeq = next
  return next
}

function shouldAwaitPaneWebglBeforeMeasure(session: ConnectPanePtySession): boolean {
  return (
    !session.disposed &&
    !timedOutWebglWaitSessions.has(session) &&
    isPaneAwaitingWebglAddon(session.pane) &&
    !isTerminalWebglAddonLoadExhausted()
  )
}

function awaitPaneWebglSettled(session: ConnectPanePtySession): Promise<void> {
  return new Promise<void>((resolve) => {
    // Keep input-recovery grace active during the bounded WebGL wait so early typing cannot remount a healthy pane.
    const ownedConnectGrace = session.transportConnectInFlightSince === null
    if (ownedConnectGrace) {
      session.transportConnectInFlightSince = Date.now()
    }
    let settled = false
    let unsubscribeReadiness: (() => void) | null = null
    let unsubscribeLoader: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const release = (timedOut = false): void => {
      if (settled) {
        return
      }
      settled = true
      if (timedOut) {
        timedOutWebglWaitSessions.add(session)
      }
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unsubscribeReadiness?.()
      unsubscribeReadiness = null
      unsubscribeLoader?.()
      unsubscribeLoader = null
      if (ownedConnectGrace) {
        session.transportConnectInFlightSince = null
      }
      const index = session.waitTeardowns.indexOf(onDispose)
      if (index !== -1) {
        session.waitTeardowns.splice(index, 1)
      }
      resolve()
    }
    const onDispose = (): void => release(false)
    // Subscribe to per-pane readiness too so DEC-deferred panes wake immediately once attached even after the loader settled.
    unsubscribeReadiness = subscribePaneWebglReadiness(session.pane, () => release(false))
    unsubscribeLoader = subscribeTerminalWebglAddonSettled(() => {
      if (!isPaneAwaitingWebglAddon(session.pane)) {
        release(false)
      }
    })
    timer = setTimeout(() => release(true), WEBGL_SETTLE_WAIT_MS)
    session.waitTeardowns.push(onDispose)
    if (!isPaneAwaitingWebglAddon(session.pane)) {
      release(false)
      return
    }
    void primeTerminalWebglAddon()
  })
}

/** Retains a post-WebGL / first-measurable fit recovery check until the final fit lands. */
export function watchPostWebglFitRecovery(
  session: Pick<ConnectPanePtySession, 'pane' | 'waitTeardowns'>,
  options: {
    isStillCurrent: () => boolean
    shouldRecover: (dims: { cols: number; rows: number }) => boolean
    recover: () => void
    /** True when the pane was hidden/unmeasurable and must wait for an actual fit before evaluating. */
    requireFit?: boolean
  }
): () => void {
  const terminal = session.pane.terminal
  activePostWebglRecoveryCleanup.get(terminal)?.()
  let cleanedUp = false
  let unsubscribeFit: (() => void) | null = null
  let unsubscribeSettled: (() => void) | null = null
  let unsubscribeReadiness: (() => void) | null = null

  const cleanup = (): void => {
    if (cleanedUp) {
      return
    }
    cleanedUp = true
    markPaneNeedsPostWebglRecovery(terminal, false)
    unsubscribeFit?.()
    unsubscribeFit = null
    unsubscribeSettled?.()
    unsubscribeSettled = null
    unsubscribeReadiness?.()
    unsubscribeReadiness = null
    if (activePostWebglRecoveryCleanup.get(terminal) === cleanup) {
      activePostWebglRecoveryCleanup.delete(terminal)
    }
    const index = session.waitTeardowns?.indexOf(cleanup) ?? -1
    if (index !== -1) {
      session.waitTeardowns.splice(index, 1)
    }
  }

  const evaluateIfFinal = (fromFit: boolean): void => {
    if (cleanedUp) {
      return
    }
    if (!options.isStillCurrent()) {
      cleanup()
      return
    }
    if (options.requireFit && !fromFit) {
      return
    }
    if (isPaneAwaitingWebglAddon(session.pane) || isPanePendingWebglRefit(session.pane)) {
      return
    }
    cleanup()
    if (options.shouldRecover({ cols: terminal.cols, rows: terminal.rows })) {
      options.recover()
    }
  }

  markPaneNeedsPostWebglRecovery(terminal, true)
  activePostWebglRecoveryCleanup.set(terminal, cleanup)
  session.waitTeardowns?.push(cleanup)
  unsubscribeFit = onPaneFitSucceeded((fittedPane) => {
    // Compare by terminal identity: onPaneCreated wraps ManagedPaneInternal in a distinct public facade.
    if (fittedPane.terminal === terminal) {
      evaluateIfFinal(true)
    }
  })
  unsubscribeSettled = subscribeTerminalWebglAddonSettled(() => {
    evaluateIfFinal(false)
  })
  unsubscribeReadiness = subscribePaneWebglReadiness(session.pane, () => {
    evaluateIfFinal(false)
  })
  return cleanup
}

/** Unsized ANSI addresses the current grid. Snapshots and sized replays instead supply their own capture dimensions. */
export function runStructuralReattachAfterWebgl(
  session: ConnectPanePtySession,
  payload: Pick<
    ReattachPayloadContext,
    'isCurrentReattachPayload' | 'connectResult' | 'prefetchedParkModelSnapshot'
  > &
    Partial<Pick<ReattachPayloadContext, 'ptyId' | 'reattachGeneration'>>,
  apply: () => Promise<void>,
  afterRestore: () => Promise<void>
): Promise<void> {
  const screenSeq = bumpScreenReplacementSeq(session)
  const isCurrentScreenPayload = (): boolean =>
    payload.isCurrentReattachPayload() && session.screenReplacementSeq === screenSeq
  const hasBoundedReplayCapture = isWithinTerminalViewportLimits(
    payload.connectResult?.replayCols ?? payload.connectResult?.snapshotCols,
    payload.connectResult?.replayRows ?? payload.connectResult?.snapshotRows
  )
  const unsizedReplay = Boolean(
    payload.connectResult?.replay &&
    !hasBoundedReplayCapture &&
    !payload.connectResult.snapshot &&
    !payload.prefetchedParkModelSnapshot &&
    !payload.connectResult.coldRestore
  )
  const resolveOwnerOverride = (): { cols: number; rows: number } | null => {
    const ptyId = payload.ptyId ?? session.pane.container?.dataset?.ptyId
    if (!ptyId) {
      return null
    }
    const override = getFitOverrideForPty(ptyId)
    return override ? { cols: override.cols, rows: override.rows } : null
  }
  const runReplay = (): Promise<void> =>
    session.structuralReplayCoordinator.run(
      async () => {
        if (!isCurrentScreenPayload()) {
          return
        }
        let provisionalGrid: { cols: number; rows: number; unmeasurable: boolean } | null = null
        if (unsizedReplay) {
          const override = resolveOwnerOverride()
          const proposed = override ?? readProposedPaneFitDimensions(session.pane)
          if (
            proposed &&
            proposed.cols > 0 &&
            proposed.rows > 0 &&
            (session.pane.terminal.cols !== proposed.cols ||
              session.pane.terminal.rows !== proposed.rows)
          ) {
            session.suppressStructuralReplayPtyResize = true
            try {
              session.pane.terminal.resize(proposed.cols, proposed.rows)
            } finally {
              session.suppressStructuralReplayPtyResize = false
            }
          }
          if (
            !override &&
            (proposed === null ||
              isPaneAwaitingWebglAddon(session.pane) ||
              isPanePendingWebglRefit(session.pane))
          ) {
            provisionalGrid = {
              cols: session.pane.terminal.cols,
              rows: session.pane.terminal.rows,
              unmeasurable: proposed === null
            }
          }
        }
        await apply()
        if (provisionalGrid !== null && isCurrentScreenPayload()) {
          const { cols: provisionalCols, rows: provisionalRows, unmeasurable } = provisionalGrid
          const reattachGeneration = payload.reattachGeneration
          watchPostWebglFitRecovery(session, {
            requireFit: unmeasurable,
            isStillCurrent: () =>
              isCurrentScreenPayload() &&
              (reattachGeneration === undefined ||
                session.authoritativeReattachGeneration === reattachGeneration),
            shouldRecover: ({ cols, rows }) => cols !== provisionalCols || rows !== provisionalRows,
            recover: () => {
              // Legacy relay transports have no main model snapshot even though they define serializeBuffer; ask the bridge for an ordered reread first.
              if (session.transport?.requestOrderedReplay?.()) {
                return
              }
              session.markHiddenOutputRestoreNeeded?.()
            }
          })
        }
      },
      { shouldRestore: isCurrentScreenPayload, afterRestore }
    )

  // Wait for WebGL before locking the replay coordinator so a stalled import never blocks presentation/scroll rebuilds.
  if (unsizedReplay && !resolveOwnerOverride() && shouldAwaitPaneWebglBeforeMeasure(session)) {
    return awaitPaneWebglSettled(session).then(() => {
      if (!isCurrentScreenPayload()) {
        return
      }
      return runReplay()
    })
  }
  return runReplay()
}
