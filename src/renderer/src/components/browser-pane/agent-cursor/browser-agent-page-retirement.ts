import { resolvePendingBrowserAgentActivity } from '@/runtime/web-session-tabs-sync/agent-status/mirrored-browser-agent-activity'
import type { StoreObserverHost } from '@/store/store-observer-installers'
import {
  forgetBrowserAgentPage,
  hasTrackedBrowserAgentPageState
} from './browser-agent-activity-state'

/** Centrally retires agent cursor/generation caches whenever any store path removes browser pages (preserving moved pages). */
export function installBrowserAgentPageRetirement(store: StoreObserverHost): void {
  store.subscribe((state, previous) => {
    const nextPages = state.browserPagesByWorkspace
    const prevPages = previous.browserPagesByWorkspace
    if (
      nextPages !== prevPages ||
      state.browserTabsByWorktree !== previous.browserTabsByWorktree ||
      state.remoteBrowserPageHandlesByPageId !== previous.remoteBrowserPageHandlesByPageId
    ) {
      resolvePendingBrowserAgentActivity(state)
    }
    if (nextPages === prevPages || !hasTrackedBrowserAgentPageState()) {
      return
    }
    const removedCandidates = new Set<string>()
    for (const workspaceId of Object.keys(prevPages)) {
      const before = prevPages[workspaceId]
      if (!before || before === nextPages[workspaceId]) {
        continue
      }
      for (const page of before) {
        removedCandidates.add(page.id)
      }
    }
    if (removedCandidates.size === 0) {
      return
    }
    for (const workspaceId of Object.keys(nextPages)) {
      for (const page of nextPages[workspaceId] ?? []) {
        removedCandidates.delete(page.id)
      }
      if (removedCandidates.size === 0) {
        return
      }
    }
    for (const pageId of removedCandidates) {
      forgetBrowserAgentPage(pageId)
    }
  })
}
