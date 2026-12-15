import type { LegacyRelayBridgeAttachResult } from '../../../../../../shared/remote-runtime/relay/legacy-relay-bridge-contract'
import { isWithinTerminalViewportLimits } from '../../../../../../shared/terminal/viewport/terminal-viewport'
import type { PtyConnectResult, PtyReplayDataMeta } from '../pty-transport-types'
import { legacyRelayBridgeUnreachableMessage } from './legacy-relay-bridge-copy'

export function buildLegacyRelayReplayMeta(event: {
  cols?: number
  rows?: number
}): PtyReplayDataMeta {
  return {
    clearBeforeReplay: true,
    ...(isWithinTerminalViewportLimits(event.cols, event.rows)
      ? { snapshotCols: event.cols, snapshotRows: event.rows }
      : {})
  }
}

export function buildLegacyRelayConnectResult(
  ptyId: string,
  result: Extract<LegacyRelayBridgeAttachResult, { status: 'attached' }>
): PtyConnectResult {
  return {
    id: ptyId,
    isReattach: true,
    replay: result.replay,
    ...(isWithinTerminalViewportLimits(result.cols, result.rows)
      ? { replayCols: result.cols, replayRows: result.rows }
      : {})
  }
}

/** Tracks the newest issued attach viewer and detaches superseded or dropped acquisitions. */
export function createLegacyRelayViewerTracker(detach: (acquisitionId: number) => void): {
  nextSeq: () => number
  current: () => number | null
  adopt: (seq: number, acquisitionId: number) => void
  drop: () => void
} {
  let viewer: number | null = null
  const seqs = { issued: 0, viewer: 0 }
  return {
    nextSeq: () => ++seqs.issued,
    current: () => viewer,
    adopt: (seq, acquisitionId) => {
      if (seq < seqs.viewer) {
        detach(acquisitionId)
        return
      }
      if (viewer !== null && viewer !== acquisitionId) {
        detach(viewer)
      }
      viewer = acquisitionId
      seqs.viewer = seq
    },
    drop: () => {
      if (viewer !== null) {
        detach(viewer)
      }
      viewer = null
    }
  }
}

/** Tracks the active unreachable banner message so repeated probes emit once and clear cleanly. */
export function createLegacyRelayUnreachableTracker(
  getCallbacks: () => {
    onError?: (message: string) => void
    onErrorCleared?: (message: string) => void
  } | null
): { show: () => void; clear: () => void } {
  let message: string | null = null
  return {
    show: () => {
      if (message === null) {
        message = legacyRelayBridgeUnreachableMessage()
        getCallbacks()?.onError?.(message)
      }
    },
    clear: () => {
      if (message !== null) {
        const previous = message
        message = null
        getCallbacks()?.onErrorCleared?.(previous)
      }
    }
  }
}
