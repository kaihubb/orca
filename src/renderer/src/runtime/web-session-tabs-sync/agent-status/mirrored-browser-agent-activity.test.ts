import { expect, it, onTestFinished } from 'vitest'
import {
  forgetBrowserAgentPage,
  setBrowserAgentPageActive
} from '@/components/browser-pane/agent-cursor/browser-agent-activity-state'
import { isRetiredActivityId } from '@/components/browser-pane/agent-cursor/browser-agent-cursor-staging'
import { setFrameDrawnServerWorkspaces } from '../frame-drawn/frame-drawn-server-workspace-set'
import { applyWebSessionTabsSnapshot } from '../snapshots/snapshot-api'
import {
  ENV,
  makeSnapshot,
  makeState,
  resetWebSessionTabsSyncTestState,
  WT
} from '../testing/web-session-tabs-sync.test-fixture'

it('retires only the server activity when a client handoff crosses the switch to layout frames', () => {
  const server = {
    type: 'browser' as const,
    id: 'tab',
    browserWorkspaceId: 'workspace',
    browserPageId: 'page',
    title: 'Page',
    url: 'https://example.com/',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    isActive: true,
    agentDriving: true as const,
    agentDrivingActivityId: 'server'
  }
  const handoff = makeSnapshot([
    {
      ...server,
      agentDriving: undefined,
      agentDrivingActivityId: undefined,
      placement: {
        kind: 'client',
        browserHostClientId: 'client',
        browserHostGeneration: 1,
        pageHostGeneration: 1
      }
    }
  ])
  onTestFinished(() => {
    setFrameDrawnServerWorkspaces(ENV, new Set())
    forgetBrowserAgentPage('page')
    resetWebSessionTabsSyncTestState()
  })

  const state = makeState()
  Object.assign(state, applyWebSessionTabsSnapshot(state, makeSnapshot([server]), ENV))
  setFrameDrawnServerWorkspaces(ENV, new Set([WT]))
  applyWebSessionTabsSnapshot(state, handoff, ENV)
  expect(isRetiredActivityId('page', 'server')).toBe(true)

  applyWebSessionTabsSnapshot(state, makeSnapshot([server]), ENV)
  setBrowserAgentPageActive('page', true, WT, undefined, undefined, 'local')
  applyWebSessionTabsSnapshot(state, handoff, ENV)
  expect(isRetiredActivityId('page', 'local')).toBe(false)
})
