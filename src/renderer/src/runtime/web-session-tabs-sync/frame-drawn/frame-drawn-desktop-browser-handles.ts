import {
  forgetBrowserAgentPage,
  mirrorBrowserAgentPageActive
} from '@/components/browser-pane/agent-cursor/browser-agent-activity-state'
import { annotateBrowserPageHandles } from '@/store/slices/browser/hosts/browser-initialization-presentation-ownership'
import { browserInitializationReceiptStale } from '../tab-projection/browser-initialization-presentation'
import type { RuntimeMobileSessionTabsResult } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { markWebSessionBrowserPlacementAdopted } from '../../browser/placement/web-session-browser-placement'
import { isWebSessionTabsWorktreeRemovalFrame } from '../tracking/session-tabs-inventory-absence'
import { findBrowserWorkspaceForRemotePage } from '../tab-projection/mirrored-browser-tabs'
import type { WebSessionTabsBatchContext, WebSessionTabsSyncState } from '../state'
import { writableWebSessionTabsRecord } from '../snapshots/state-equality-core'
import { isReadyBrowserTab } from '../tab-projection/terminal-surfaces'

const mirroredServerPageIdsByScope = new Map<string, Set<string>>()

function serverScopeKey(environmentId: string, worktreeId: string): string {
  return `${environmentId}\0${worktreeId}`
}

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
    // A frame names its page by the server's id, so a page it drew has no handle to match by.
    const pageId =
      findBrowserWorkspaceForRemotePage(state, worktreeId, environmentId, tab.browserPageId)?.page
        .id ?? framePageId(state, worktreeId, tab.browserPageId)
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

function framePageId(
  state: WebSessionTabsSyncState,
  worktreeId: string,
  pageId: string
): string | null {
  return (state.browserTabsByWorktree[worktreeId] ?? []).some((workspace) =>
    (state.browserPagesByWorkspace[workspace.id] ?? []).some((page) => page.id === pageId)
  )
    ? pageId
    : null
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
  const key = serverScopeKey(environmentId, worktreeId)
  const previous = mirroredServerPageIdsByScope.get(key)
  if (isWebSessionTabsWorktreeRemovalFrame(snapshot)) {
    if (previous) {
      mirroredServerPageIdsByScope.delete(key)
      for (const pageId of previous) {
        mirrorBrowserAgentPageActive(pageId, false, worktreeId)
        forgetBrowserAgentPage(pageId)
      }
    }
    return
  }
  const next = new Set<string>()
  for (const tab of snapshot.tabs) {
    if (!isReadyBrowserTab(tab) || tab.placement?.kind === 'client') {
      continue
    }
    const pageId =
      findBrowserWorkspaceForRemotePage(state, worktreeId, environmentId, tab.browserPageId)?.page
        .id ?? framePageId(state, worktreeId, tab.browserPageId)
    if (!pageId) {
      continue
    }
    next.add(pageId)
    mirrorBrowserAgentPageActive(
      pageId,
      tab.agentDriving === true,
      worktreeId,
      tab.agentDrivingActivityId
    )
  }
  if (previous) {
    for (const pageId of previous) {
      if (!next.has(pageId)) {
        mirrorBrowserAgentPageActive(pageId, false, worktreeId)
      }
    }
  }
  if (next.size > 0) {
    mirroredServerPageIdsByScope.set(key, next)
  } else {
    mirroredServerPageIdsByScope.delete(key)
  }
}
