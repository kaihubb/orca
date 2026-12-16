import {
  forgetMirroredBrowserAgentActivity,
  frameBrowserPageId,
  syncMirroredBrowserAgentActivity,
  type MirroredBrowserAgentRow
} from '../agent-status/mirrored-browser-agent-activity'
import { annotateBrowserPageHandles } from '@/store/slices/browser/hosts/browser-initialization-presentation-ownership'
import { browserInitializationReceiptStale } from '../tab-projection/browser-initialization-presentation'
import type { RuntimeMobileSessionTabsResult } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { markWebSessionBrowserPlacementAdopted } from '../../browser/placement/web-session-browser-placement'
import { isWebSessionTabsWorktreeRemovalFrame } from '../tracking/session-tabs-inventory-absence'
import type { WebSessionTabsBatchContext, WebSessionTabsSyncState } from '../state'
import { writableWebSessionTabsRecord } from '../snapshots/state-equality-core'
import { isReadyBrowserTab } from '../tab-projection/terminal-surfaces'

/** Frames own client-hosted tabs; session.tabs gives their pages the placement: a staged handle's landing, or a handle for a page the frame drew without one (L282). */
export function adoptFrameDrawnClientHostedBrowserHandles(
  state: WebSessionTabsSyncState,
  snapshot: RuntimeMobileSessionTabsResult,
  environmentId: string,
  worktreeId: string,
  batchContext?: WebSessionTabsBatchContext
): Partial<WebSessionTabsSyncState> {
  if (browserInitializationReceiptStale(snapshot)) {
    return {}
  }
  let handles = state.remoteBrowserPageHandlesByPageId
  for (const tab of snapshot.tabs) {
    if (!isReadyBrowserTab(tab) || tab.placement?.kind !== 'client') {
      continue
    }
    const pageId = frameBrowserPageId(state, { environmentId, worktreeId }, tab.browserPageId)
    const handle = pageId ? handles[pageId] : undefined
    if (!pageId || (handle && handle.staged !== true)) {
      continue
    }
    if (handles === state.remoteBrowserPageHandlesByPageId) {
      handles = writableWebSessionTabsRecord(
        state,
        'remoteBrowserPageHandlesByPageId',
        batchContext
      )
    }
    annotateBrowserPageHandles(handles, [pageId])
    handles[pageId] = {
      ...handle,
      staged: undefined,
      environmentId,
      remotePageId: tab.browserPageId,
      placement: tab.placement
    }
    markWebSessionBrowserPlacementAdopted({
      environmentId,
      worktreeId,
      remotePageId: tab.browserPageId
    })
  }
  return handles === state.remoteBrowserPageHandlesByPageId
    ? {}
    : { remoteBrowserPageHandlesByPageId: handles }
}

/** Mirrors remote server-hosted browser agent activity on accepted server-frame snapshots, including stop, removal, and client handoff. */
export function syncFrameDrawnBrowserAgentActivity(
  state: WebSessionTabsSyncState,
  snapshot: RuntimeMobileSessionTabsResult,
  environmentId: string,
  worktreeId: string
): void {
  if (browserInitializationReceiptStale(snapshot)) {
    return
  }
  if (isWebSessionTabsWorktreeRemovalFrame(snapshot)) {
    forgetMirroredBrowserAgentActivity(environmentId, worktreeId)
    return
  }
  const mirror = { environmentId, worktreeId }
  const rows: MirroredBrowserAgentRow[] = []
  for (const tab of snapshot.tabs) {
    if (isReadyBrowserTab(tab) && tab.placement?.kind !== 'client') {
      rows.push({
        pageId: frameBrowserPageId(state, mirror, tab.browserPageId),
        remotePageId: tab.browserPageId,
        agentDriving: tab.agentDriving === true,
        agentDrivingActivityId: tab.agentDrivingActivityId
      })
    }
  }
  syncMirroredBrowserAgentActivity(mirror, rows)
}
