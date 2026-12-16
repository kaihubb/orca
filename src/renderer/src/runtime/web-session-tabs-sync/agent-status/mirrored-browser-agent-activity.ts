import {
  activateMirroredBrowserAgentPage,
  releaseMirroredBrowserAgentPages,
  type BrowserAgentMirror
} from '@/components/browser-pane/agent-cursor/browser-agent-activity-state'
import { clearLegacyCursor } from '@/components/browser-pane/agent-cursor/browser-agent-cursor-staging'
import type { WebSessionTabsSyncState } from '../state'

export type MirroredBrowserAgentRow = {
  pageId: string | null
  remotePageId: string
  agentDriving: boolean
  agentDrivingActivityId?: string
}

type PendingActivity = {
  mirror: BrowserAgentMirror
  byRemotePage: Map<string, string | undefined>
}

const pendingByScope = new Map<string, PendingActivity>()

export function frameBrowserPageId(
  state: WebSessionTabsSyncState,
  { environmentId, worktreeId }: BrowserAgentMirror,
  remotePageId: string
): string | null {
  let direct: string | null = null
  for (const workspace of state.browserTabsByWorktree[worktreeId] ?? []) {
    for (const page of state.browserPagesByWorkspace[workspace.id] ?? []) {
      const handle = state.remoteBrowserPageHandlesByPageId[page.id]
      const owner = handle?.environmentId ?? page.browserRuntimeEnvironmentId
      const remoteId = handle?.remotePageId ?? page.remoteBrowserPageId
      if (owner === environmentId && remoteId === remotePageId) {
        return page.id
      }
      // A layout frame may name the server page directly before its handle lands.
      if (
        !remoteId &&
        (owner === undefined || owner === environmentId) &&
        page.id === remotePageId
      ) {
        direct = page.id
      }
    }
  }
  return direct
}

/** Both projections replace the previous snapshot, including rows still waiting for a layout. */
export function syncMirroredBrowserAgentActivity(
  mirror: BrowserAgentMirror,
  rows: readonly MirroredBrowserAgentRow[]
): void {
  const { environmentId, worktreeId } = mirror
  const key = `${environmentId}\0${worktreeId}`
  const active = new Set<string>()
  let pending: PendingActivity | undefined
  for (const { pageId, remotePageId, agentDriving, agentDrivingActivityId } of rows) {
    if (!agentDriving) {
      // An inactive snapshot supersedes any earlier unconfirmed legacy pointer.
      if (pageId) {
        clearLegacyCursor(pageId)
      }
    } else if (pageId) {
      active.add(pageId)
      activateMirroredBrowserAgentPage(pageId, mirror, agentDrivingActivityId)
    } else {
      pending ??= { mirror, byRemotePage: new Map() }
      pending.byRemotePage.set(remotePageId, agentDrivingActivityId)
    }
  }
  if (pending) {
    pendingByScope.set(key, pending)
  } else {
    pendingByScope.delete(key)
  }
  releaseMirroredBrowserAgentPages(
    (source, pageId) =>
      source.environmentId === environmentId &&
      source.worktreeId === worktreeId &&
      !active.has(pageId),
    'stopped'
  )
}

export function resolvePendingBrowserAgentActivity(state: WebSessionTabsSyncState): void {
  for (const [key, { mirror, byRemotePage }] of pendingByScope) {
    for (const [remotePageId, activityId] of byRemotePage) {
      const pageId = frameBrowserPageId(state, mirror, remotePageId)
      if (pageId) {
        byRemotePage.delete(remotePageId)
        activateMirroredBrowserAgentPage(pageId, mirror, activityId)
      }
    }
    if (!byRemotePage.size) {
      pendingByScope.delete(key)
    }
  }
}

export function forgetMirroredBrowserAgentActivity(
  environmentId?: string,
  worktreeId?: string
): void {
  const matches = (mirror: BrowserAgentMirror): boolean =>
    (environmentId === undefined || mirror.environmentId === environmentId) &&
    (worktreeId === undefined || mirror.worktreeId === worktreeId)
  for (const [key, { mirror }] of pendingByScope) {
    if (matches(mirror)) {
      pendingByScope.delete(key)
    }
  }
  releaseMirroredBrowserAgentPages(matches, 'retired')
}
