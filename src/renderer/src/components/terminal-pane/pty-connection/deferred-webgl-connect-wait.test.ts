import { Terminal } from '@xterm/headless'
import { expect, it, onTestFinished, vi } from 'vitest'
import { setFitOverride } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import { notifyPaneFitSucceeded } from '@/lib/pane-manager/terminal-fit/pane-fit-webgl-attach-signal'
import { getTerminalWebglAddonConstructor } from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import type { ConnectPanePtySession } from './connect-pane-pty-session'
import {
  bumpScreenReplacementSeq,
  runStructuralReattachAfterWebgl,
  watchPostWebglFitRecovery
} from './deferred-webgl-connect-wait'

let awaitingWebgl = true
let pendingWebglRefit = false
const readinessListeners = new Set<() => void>()

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))
vi.mock('@/lib/pane-manager/terminal-rendering/pane-webgl-renderer', () => ({
  isPaneAwaitingWebglAddon: () => awaitingWebgl,
  isPanePendingWebglRefit: () => pendingWebglRefit,
  subscribePaneWebglReadiness: (_pane: unknown, listener: () => void) => {
    readinessListeners.add(listener)
    return () => readinessListeners.delete(listener)
  }
}))

it('restores snapshots and bounded sized replays immediately, measures unsized ANSI after attach before refit, rejects oversized capture dims, and respects owner overrides', async () => {
  awaitingWebgl = true
  pendingWebglRefit = false
  const terminal = new Terminal({ cols: 98, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  let proposedCols = 98
  const fitAddon = {
    proposeDimensions: () => ({
      cols: getTerminalWebglAddonConstructor() ? proposedCols : 98,
      rows: 24
    })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the replay gate uses only the pane grid, wait lifecycle and serialized apply callback.
  const session = {
    pane: { terminal, fitAddon },
    disposed: false,
    waitTeardowns: [],
    transportConnectInFlightSince: null,
    structuralReplayCoordinator: { run: (apply: () => Promise<void>) => apply() }
  } as unknown as ConnectPanePtySession
  const payload = { isCurrentReattachPayload: () => true, prefetchedParkModelSnapshot: null }
  const restored = () => Promise.resolve()

  let snapshotApplied = false
  const snapshot = runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', snapshot: 'image', snapshotCols: 100, snapshotRows: 24 }
    },
    async () => {
      snapshotApplied = true
    },
    restored
  )
  expect(snapshotApplied).toBe(true)
  await snapshot

  let sizedReplayApplied = false
  const sizedReplay = runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', replay: 'tail', replayCols: 100, replayRows: 24 }
    },
    async () => {
      sizedReplayApplied = true
    },
    restored
  )
  expect(sizedReplayApplied).toBe(true)
  await sizedReplay

  // Oversized 10000x10000 capture dims are dropped so unsized measurement runs instead of allocating huge buffers.
  proposedCols = 100
  const replay = '\x1b[1;99HA\x1b[1;100HB'
  await runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', replay, replayCols: 10_000, replayRows: 10_000 }
    },
    () => new Promise<void>((resolve) => terminal.write(replay, resolve)),
    restored
  )
  expect(terminal.cols).toBe(100)
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 98)).toBe('AB')

  // After WebGL attaches (awaiting=false) but before refit rAF fires (pendingRefit=true), unsized ANSI must still measure 112 cols.
  awaitingWebgl = false
  pendingWebglRefit = true
  proposedCols = 112
  const wideReplay = '\x1b[1;111HA\x1b[1;112HB'
  await runStructuralReattachAfterWebgl(
    session,
    { ...payload, connectResult: { id: 'pty', replay: wideReplay } },
    () => new Promise<void>((resolve) => terminal.write(wideReplay, resolve)),
    restored
  )
  expect(terminal.cols).toBe(112)
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 110)).toBe('AB')

  // Owner override takes precedence over local proposed dimensions.
  const overridePtyId = 'pty-override-test'
  setFitOverride(overridePtyId, 'mobile-fit', 84, 24)
  onTestFinished(() => setFitOverride(overridePtyId, 'desktop-fit', 84, 24))
  const overrideReplay = '\x1b[1;83HX\x1b[1;84HY'
  await runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      ptyId: overridePtyId,
      connectResult: { id: overridePtyId, replay: overrideReplay }
    },
    () => new Promise<void>((resolve) => terminal.write(overrideReplay, resolve)),
    restored
  )
  expect(terminal.cols).toBe(84)
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 82)).toBe('XY')
})

it('matches distinct public and internal pane wrappers for skipped alt-frame, row-only, hidden-pane, and legacy relay recovery', async () => {
  awaitingWebgl = true
  pendingWebglRefit = false
  const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  // Distinct public wrapper (onPaneCreated) vs internal pane (safeFit) share the same terminal instance.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recovery watcher checks only terminal identity and dimensions.
  const publicPane = { terminal } as unknown as ConnectPanePtySession['pane']
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fit signal carries ManagedPaneInternal with the same terminal.
  const internalPane = { terminal } as unknown as ConnectPanePtySession['pane']
  let recoveries = 0

  watchPostWebglFitRecovery(
    { pane: publicPane, waitTeardowns: [] },
    {
      isStillCurrent: () => true,
      shouldRecover: ({ cols }) => cols === 112,
      recover: () => {
        recoveries += 1
      }
    }
  )

  notifyPaneFitSucceeded(internalPane)
  expect(recoveries).toBe(0)

  awaitingWebgl = false
  pendingWebglRefit = true
  notifyPaneFitSucceeded(internalPane)
  expect(recoveries).toBe(0)

  pendingWebglRefit = false
  terminal.resize(112, 24)
  notifyPaneFitSucceeded(internalPane)
  expect(recoveries).toBe(1)

  // Hidden unmeasurable pane with a legacy bridge recovers via ordered replay even on a row-only change (24 -> 26) and even though serializeBuffer exists on the transport.
  let orderedReplays = 0
  let hiddenRestores = 0
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal session stub for hidden unsized replay recovery.
  const legacySession = {
    pane: { terminal, fitAddon: { proposeDimensions: () => null } },
    disposed: false,
    waitTeardowns: [],
    transportConnectInFlightSince: null,
    canUseHiddenOutputSnapshot: () => true,
    markHiddenOutputRestoreNeeded: () => {
      hiddenRestores += 1
    },
    transport: {
      getPtyId: () => 'ssh:host@@1',
      requestOrderedReplay: () => {
        orderedReplays += 1
        return true
      }
    },
    structuralReplayCoordinator: { run: (apply: () => Promise<void>) => apply() }
  } as unknown as ConnectPanePtySession

  await runStructuralReattachAfterWebgl(
    legacySession,
    {
      isCurrentReattachPayload: () => true,
      prefetchedParkModelSnapshot: null,
      ptyId: 'ssh:host@@1',
      connectResult: { id: 'ssh:host@@1', replay: 'hidden-replay' }
    },
    async () => {},
    async () => {}
  )
  terminal.resize(112, 26)
  notifyPaneFitSucceeded(internalPane)
  expect(orderedReplays).toBe(1)
  expect(hiddenRestores).toBe(0)
})

it('supersedes a waiting attach when a newer same-PTY replay arrives and wakes immediately on per-pane readiness', async () => {
  awaitingWebgl = true
  pendingWebglRefit = false
  readinessListeners.clear()
  const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal session stub for wait supersession check.
  const session = {
    pane: { terminal, fitAddon: { proposeDimensions: () => ({ cols: 112, rows: 24 }) } },
    disposed: false,
    waitTeardowns: [],
    transportConnectInFlightSince: null,
    structuralReplayCoordinator: { run: (apply: () => Promise<void>) => apply() }
  } as unknown as ConnectPanePtySession

  let olderApplied = false
  const olderAttach = runStructuralReattachAfterWebgl(
    session,
    {
      isCurrentReattachPayload: () => true,
      prefetchedParkModelSnapshot: null,
      connectResult: { id: 'pty', replay: 'older' }
    },
    async () => {
      olderApplied = true
    },
    async () => {}
  )
  // Newer same-PTY replay bumps screenReplacementSeq while older attach is awaiting WebGL.
  bumpScreenReplacementSeq(session)
  // Per-pane readiness releases the wait immediately without waiting for the 250ms timeout.
  awaitingWebgl = false
  for (const listener of Array.from(readinessListeners)) {
    listener()
  }
  await olderAttach
  expect(olderApplied).toBe(false)
})
