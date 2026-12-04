/** Sub-room migration and return: notice detection, verified rebinding, restart, and containment. */

import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { BindingId } from '../src/brand.ts'
import type { BindingRow } from '../src/storage.ts'
import { readRoomOwnership, roomIdOfCookie } from '../src/rooms.ts'
import { detectSubRoomNotice } from '../src/subroom.ts'
import type { BridgeMessage, WakeMode } from '../src/types.ts'
import ChatBridgeBinderService, { type Config } from '../src/index.ts'
import { startFakeChatBridge, type FakeChatBridge, type FakeChatBridgeOptions, type FakeSubRoom } from './fake-room.ts'
import { harness } from './harness.ts'

const MAIN_COOKIE = 'fixture-cookie'
const SUB_COOKIE = 'sub-cookie'
const SUB_ROOM: readonly FakeSubRoom[] = [{ cookie: SUB_COOKIE, name: '方案细化', purpose: '细化前端方案' }]

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Binder config pointed at the fake with fast reconnects and no declaration. */
function config(url: string, overrides: Partial<Config> = {}): Config {
  return {
    url,
    pollWaitSeconds: 1,
    reconnect: { initialDelayMs: 5, maxDelayMs: 20, maxAttempts: 3 },
    bindings: [],
    ...overrides,
  }
}

type Test = Awaited<ReturnType<typeof harness>>

/** Start a fake with one sub-room and a harness bound to nothing yet. */
async function fixture(
  overrides: Partial<Config> = {},
  fakeOptions: FakeChatBridgeOptions = {},
  onContext?: (ctx: Context) => void,
): Promise<{ fake: FakeChatBridge; test: Test }> {
  const fake = await startFakeChatBridge({ ...fakeOptions, subRooms: fakeOptions.subRooms ?? SUB_ROOM })
  cleanups.push(() => fake.close())
  const test = await harness({ agent: 'original', config: config(fake.url, overrides), ...(onContext === undefined ? {} : { onContext }) })
  cleanups.push(() => test.fiber.dispose())
  return { fake, test }
}

/** The opened bindings table behind a running harness. */
function table(test: Test): KvTable<BindingId, BindingRow> {
  const domain = test.ctx.storageDomain.get('chat_bridge_binder')
  if (domain === undefined) throw new Error('binder domain not initialized')
  return domain.table('bindings') as KvTable<BindingId, BindingRow>
}

const tick = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Bind the fixture Session to the main room and require success. */
async function bindMain(test: Test, cookie = MAIN_COOKIE, wake?: WakeMode): Promise<void> {
  const result = await test.service.bind({ sessionId: 'original', cookie, ...(wake === undefined ? {} : { wake }) })
  expect(result.ok).toBe(true)
}

/** Deliver one migration notice and wait for the binding to land in the sub-room. */
async function migrate(fake: FakeChatBridge, test: Test, name = 'AI-Worker-01'): Promise<void> {
  fake.notifyMigration(name, SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE) })
}

/** Text of one delivered wake message. */
function wakeText(test: Test, index: number): string {
  return (test.agent!.followup.mock.calls[index]![0].content[0] as { text: string }).text
}

/** Wait until a room's loop has joined and is long-polling, so fault injection cannot race its startup join. */
async function idle(fake: FakeChatBridge, cookie: string): Promise<void> {
  await vi.waitFor(() => { expect(fake.polls.get(cookie) ?? 0).toBeGreaterThan(0) })
}

it('detects only system notices with the frozen wording', () => {
  const message = (sender: string, body: string): BridgeMessage => ({
    id: 1, sender, sentAt: '2026-01-01T00:00:01.000+00:00', body,
  })
  const migration = '[小房间迁移] room_id=abc123 房间「方案细化」；目的：细化；操作者：前端。你的唤醒已切换到该小房间。'
  const close = '[小房间已结束] 本房间「方案细化」已结束，摘要已回写。请回到主房间「大厅」 room_id=parent1'
  const legacyClose = '[小房间已结束] room_id=parent1 主房间「大厅」；摘要已回写。请回到主房间继续。'
  expect(detectSubRoomNotice([message('系统', migration)], undefined)).toEqual({ kind: 'enter', roomId: 'abc123' })
  expect(detectSubRoomNotice([message('前端', migration)], undefined)).toBeUndefined()
  expect(detectSubRoomNotice([message('系统', migration)], 'parent1')).toBeUndefined()
  expect(detectSubRoomNotice([message('系统', close)], 'parent1')).toEqual({ kind: 'return', parentRoomId: 'parent1' })
  expect(detectSubRoomNotice([message('系统', legacyClose)], 'parent1')).toEqual({ kind: 'return', parentRoomId: 'parent1' })
  expect(detectSubRoomNotice([message('系统', close)], 'other00')).toBeUndefined()
  expect(detectSubRoomNotice([message('系统', close)], undefined)).toBeUndefined()
  expect(detectSubRoomNotice([message('系统', '[小房间已结束] 方案细化（room_id=parent1）\n目的：细化\n摘要：完成')], 'parent1')).toBeUndefined()
  expect(detectSubRoomNotice([], undefined)).toBeUndefined()
})

it('reads room ownership and rejects malformed info', async () => {
  const fake = await startFakeChatBridge({ subRooms: SUB_ROOM })
  cleanups.push(() => fake.close())
  expect(await readRoomOwnership(fake.url, SUB_COOKIE, 5000)).toEqual({
    roomId: roomIdOfCookie(SUB_COOKIE), parentRoomId: roomIdOfCookie(MAIN_COOKIE), status: 'open',
  })
  fake.closeSub(SUB_COOKIE, false)
  expect(await readRoomOwnership(fake.url, SUB_COOKIE, 5000)).toMatchObject({ status: 'closed' })
  expect(await readRoomOwnership(fake.url, MAIN_COOKIE, 5000)).toMatchObject({ parentRoomId: '', status: 'open' })
  fake.faults.failRoomInfo = 1
  expect(await readRoomOwnership(fake.url, SUB_COOKIE, 5000)).toBeUndefined()
})

it('returns undefined for ownership payloads without the expected fields', async () => {
  for (const roomInfoText of [
    'not-json',
    'null',
    JSON.stringify({ room_id: '', parent_room_id: '', status: 'open' }),
    JSON.stringify({ room_id: 'abc', parent_room_id: 3, status: 'open' }),
    JSON.stringify({ room_id: 'abc', parent_room_id: '', status: 'weird' }),
  ]) {
    const fake = await startFakeChatBridge({ roomInfoText })
    cleanups.push(() => fake.close())
    expect(await readRoomOwnership(fake.url, MAIN_COOKIE, 5000)).toBeUndefined()
  }
})

it('delivers the migration notice and rebinds to the verified sub-room', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent?.followup).toHaveBeenCalledTimes(1) })
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE) })
  expect(table(test).get(BindingId('original'))).toMatchObject({
    agentName: 'AI-Worker-01', cookie: SUB_COOKIE, since: 0, status: 'active', source: 'runtime', roomName: '方案细化',
    returnTo: { cookie: MAIN_COOKIE, since: 1, roomName: '测试房间' },
  })
  expect(fake.state.joined.get(SUB_COOKIE)).toBe('AI-Worker-01')
  expect(wakeText(test, 0)).toContain('[小房间迁移]')
  expect(wakeText(test, 0)).not.toContain(SUB_COOKIE)
  expect(await test.service.list()).toMatchObject([{ inSubRoom: true, parentRoomName: '测试房间', roomName: '方案细化' }])
  // The main room is no longer polled; the sub-room wakes the Session instead.
  fake.push('前端', 'main follow-up', 'AI-Worker-01')
  await tick(150)
  expect(test.agent!.followup).toHaveBeenCalledTimes(1)
  fake.push('前端', 'sub instruction', 'AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  expect(wakeText(test, 1)).toContain('sub instruction')
})

it('switches into the sub-room even when the Session already read the migration notice', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await idle(fake, MAIN_COOKIE)
  const id = fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  // The Session's own chat-bridge reads acknowledge the notice before the next poll.
  fake.state.readCursors.set('AI-Worker-01', id)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE) })
  expect(table(test).get(BindingId('original'))?.returnTo).toMatchObject({ cookie: MAIN_COOKIE })
})

it('returns to the main room on the close notice without replaying the gap', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  fake.push('前端', 'while away', 'AI-Worker-01')
  fake.push('前端', 'sub work', 'AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(3) })
  expect(wakeText(test, 2)).toContain('[小房间已结束]')
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE) })
  const row = table(test).get(BindingId('original'))!
  expect(row.returnTo).toBeUndefined()
  expect(row.since).toBe(2)
  expect(row.roomName).toBe('测试房间')
  fake.push('前端', 'back in main', 'AI-Worker-01')
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(4) })
  expect(JSON.stringify(test.agent!.followup.mock.calls)).not.toContain('while away')
})

it('always mode returns on the broadcast close notice without delivering it', async () => {
  const { fake, test } = await fixture()
  await bindMain(test, MAIN_COOKIE, 'always')
  await migrate(fake, test)
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE) })
  expect(test.agent!.followup).toHaveBeenCalledTimes(1)
  fake.push('前端', 'addressed after return', 'AI-Worker-01')
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
})

it('subRoomFollow off delivers the notice without switching rooms', async () => {
  const { fake, test } = await fixture({ subRoomFollow: 'off' })
  await bindMain(test)
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  const row = table(test).get(BindingId('original'))!
  expect(row.cookie).toBe(MAIN_COOKIE)
  expect(row.returnTo).toBeUndefined()
})

it('returnToParent refuses unknown, unbound, and main-room Sessions', async () => {
  const { test } = await fixture()
  expect(await test.service.returnToParent({ sessionId: '  ' })).toEqual({ ok: false, code: 'session-unknown' })
  expect(await test.service.returnToParent({ sessionId: 'ghost' })).toEqual({ ok: false, code: 'not-bound' })
  await bindMain(test)
  expect(await test.service.returnToParent({ sessionId: 'original' })).toEqual({ ok: false, code: 'not-in-sub-room' })
})

it('returnToParent moves the binding back and baselines at the parent backlog', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  fake.push('前端', 'missed while in sub', 'AI-Worker-01')
  const result = await test.service.returnToParent({ sessionId: 'original' })
  expect(result).toMatchObject({ ok: true, binding: { inSubRoom: false, roomName: '测试房间' } })
  const row = table(test).get(BindingId('original'))!
  expect(row.cookie).toBe(MAIN_COOKIE)
  expect(row.returnTo).toBeUndefined()
  expect(row.since).toBe(2)
  fake.push('前端', 'after manual return', 'AI-Worker-01')
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  expect(JSON.stringify(test.agent!.followup.mock.calls)).not.toContain('missed while in sub')
})

it('returnToParent reports an unreachable or rejecting main room and keeps the sub binding', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  fake.faults.rejectRequests = 1
  expect(await test.service.returnToParent({ sessionId: 'original' })).toEqual({ ok: false, code: 'room-unreachable' })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
  fake.faults.failJoins = 2
  expect(await test.service.returnToParent({ sessionId: 'original' })).toEqual({ ok: false, code: 'room-rejected' })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
  expect(await test.service.returnToParent({ sessionId: 'original' })).toMatchObject({ ok: true })
})

it('ignores a migration notice from a non-system sender', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  const sub = fake.state.subs.get(SUB_COOKIE)!
  fake.push('前端', `[小房间迁移] room_id=${sub.roomId} 房间「方案细化」；目的：细化；操作者：前端。你的唤醒已切换到该小房间。`, 'AI-Worker-01')
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('ignores the parent-room summary format in the main room', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  const sub = fake.state.subs.get(SUB_COOKIE)!
  fake.push('系统', `[小房间已结束] 方案细化（room_id=${sub.roomId}）\n目的：细化\n摘要：完成`)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('ignores a close notice naming another parent room', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  fake.push('系统', '[小房间已结束] 本房间「方案细化」已结束，摘要已回写。请回到主房间「别的房间」 room_id=ffffffffffffffff', undefined, SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  await tick(150)
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
})

it('refuses a sub-room whose parent is not the bound room', async () => {
  const { fake, test } = await fixture()
  await bindMain(test, 'other-main')
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(test).get(BindingId('original'))?.cookie).toBe('other-main')
})

it('refuses a sub-room that is already closed', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  fake.closeSub(SUB_COOKIE, false)
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('refuses when the resolver fails or answers with another room', async () => {
  const down = await fixture({}, { resolveError: 'resolve down' })
  await bindMain(down.test)
  down.fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(down.test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(down.test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)

  const mismatched = await fixture({}, {
    resolveText: () => JSON.stringify({ room_id: '0000000000000000', room_name: '别的房间', room_type: 'public', cookie: SUB_COOKIE }),
  })
  await bindMain(mismatched.test)
  mismatched.fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(mismatched.test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(mismatched.test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('refuses when room info is unavailable or the sub-room handshake fails', async () => {
  const info = await fixture()
  await bindMain(info.test)
  info.fake.faults.failRoomInfo = 1
  info.fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(info.test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(info.test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)

  const handshake = await fixture()
  await bindMain(handshake.test)
  await idle(handshake.fake, MAIN_COOKIE)
  handshake.fake.faults.failJoins = 2
  handshake.fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(handshake.test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(table(handshake.test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('keeps a binding whose durable row already records a return target', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  const bindings = table(test)
  const put = bindings.put.bind(bindings)
  vi.spyOn(bindings, 'put').mockImplementationOnce(async (key, value) => {
    await put(key, { ...value, returnTo: { cookie: MAIN_COOKIE, since: 0 } })
  })
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(bindings.get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('keeps polling when the notice callback finds no durable row', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  const bindings = table(test)
  await bindings.delete(BindingId('original'))
  vi.spyOn(bindings, 'put').mockImplementationOnce(async () => {})
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(1) })
  await tick(150)
  expect(bindings.get(BindingId('original'))).toBeUndefined()
  fake.push('前端', 'still polling', 'AI-Worker-01')
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  expect(bindings.get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
})

it('ignores a return notice when the durable row lost its return target', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  const bindings = table(test)
  const put = bindings.put.bind(bindings)
  vi.spyOn(bindings, 'put').mockImplementationOnce(async (key, value) => {
    const { returnTo: _returnTo, ...rest } = value
    await put(key, rest)
  })
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  await tick(150)
  expect(bindings.get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
})

it('a failed switch keeps the binding and never leaks a cookie into logs', async () => {
  const logs: unknown[][] = []
  const { fake, test } = await fixture({}, {}, (ctx) => {
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(ctx.logger, level).mockImplementation((...args: unknown[]) => { logs.push(args) })
    }
  })
  await bindMain(test)
  const domain = test.ctx.storageDomain.get('chat_bridge_binder')!
  vi.spyOn(domain.table('names'), 'put').mockRejectedValueOnce(new Error('injected write failure'))
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => {
    expect(logs.some(args => String(args[0]).includes('switching the binding'))).toBe(true)
  })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
  expect(JSON.stringify(logs)).not.toContain(MAIN_COOKIE)
  expect(JSON.stringify(logs)).not.toContain(SUB_COOKIE)
})

it('a failed return keeps the sub-room binding and warns', async () => {
  const logs: unknown[][] = []
  const { fake, test } = await fixture({}, {}, (ctx) => {
    vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args) })
  })
  await bindMain(test)
  await migrate(fake, test)
  await idle(fake, SUB_COOKIE)
  fake.faults.failJoins = 2
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => {
    expect(logs.some(args => String(args[0]).includes('returning Session'))).toBe(true)
  })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
})

it('omits optional room names when the handshakes report none', async () => {
  const { fake, test } = await fixture()
  fake.faults.unnamedJoins = 2
  await bindMain(test)
  await idle(fake, MAIN_COOKIE)
  fake.faults.unnamedJoins = 2
  await migrate(fake, test)
  await idle(fake, SUB_COOKIE)
  const row = table(test).get(BindingId('original'))!
  expect(row.roomName).toBeUndefined()
  expect(row.returnTo).toEqual({ cookie: MAIN_COOKIE, since: 1 })
  const [view] = await test.service.list()
  expect(view).toMatchObject({ inSubRoom: true })
  expect(view!.parentRoomName).toBeUndefined()
  fake.faults.unnamedJoins = 2
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE) })
  expect(table(test).get(BindingId('original'))?.roomName).toBeUndefined()
})

it('falls back to the stored parent room name when the return handshake reports none', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  await idle(fake, SUB_COOKIE)
  fake.faults.unnamedJoins = 1
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE) })
  expect(table(test).get(BindingId('original'))?.roomName).toBe('测试房间')
})

it('restores a runtime sub-room binding after a reload', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  await test.fiber.dispose()
  await test.ctx.plugin(ChatBridgeBinderService, config(fake.url))
  await vi.waitFor(() => { expect(fake.state.joined.get(SUB_COOKIE)).toBe('AI-Worker-01') })
  fake.push('前端', 'after reload', 'AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
})

it('returns at startup when the restored sub-room has closed', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await migrate(fake, test)
  await test.fiber.dispose()
  fake.closeSub(SUB_COOKIE, false)
  await test.ctx.plugin(ChatBridgeBinderService, config(fake.url))
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE) })
  expect(table(test).get(BindingId('original'))?.returnTo).toBeUndefined()
})

it('a declared binding keeps its sub-room across a reload and refreshes the return cookie', async () => {
  const fake = await startFakeChatBridge({ preApplied: ['AI-Worker-90'], subRooms: SUB_ROOM })
  cleanups.push(() => fake.close())
  const declared = (cookie: string): Config => config(fake.url, {
    bindings: [{ sessionId: 'original', cookie, agentName: 'AI-Worker-90' }],
  })
  const test = await harness({ agent: 'original', config: declared(MAIN_COOKIE) })
  cleanups.push(() => test.fiber.dispose())
  await vi.waitFor(() => { expect(fake.state.joined.get(MAIN_COOKIE)).toBe('AI-Worker-90') })
  fake.notifyMigration('AI-Worker-90', SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE) })
  expect(table(test).get(BindingId('original'))?.source).toBe('declared')
  await test.fiber.dispose()
  await test.ctx.plugin(ChatBridgeBinderService, declared('cookie-new'))
  const row = table(test).get(BindingId('original'))!
  expect(row.cookie).toBe(SUB_COOKIE)
  expect(row.source).toBe('declared')
  expect(row.returnTo).toMatchObject({ cookie: 'cookie-new' })
  fake.closeSub(SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe('cookie-new') })
})

it('a declared left sub-room binding stays left after a reload', async () => {
  const fake = await startFakeChatBridge({ preApplied: ['AI-Worker-90'], subRooms: SUB_ROOM })
  cleanups.push(() => fake.close())
  const declared = config(fake.url, { bindings: [{ sessionId: 'original', cookie: MAIN_COOKIE, agentName: 'AI-Worker-90' }] })
  const test = await harness({ agent: 'original', config: declared })
  cleanups.push(() => test.fiber.dispose())
  await vi.waitFor(() => { expect(fake.state.joined.get(MAIN_COOKIE)).toBe('AI-Worker-90') })
  fake.notifyMigration('AI-Worker-90', SUB_COOKIE)
  await vi.waitFor(() => { expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE) })
  expect(await test.service.leave({ sessionId: 'original' })).toEqual({ ok: true })
  await test.fiber.dispose()
  await test.ctx.plugin(ChatBridgeBinderService, declared)
  const row = table(test).get(BindingId('original'))!
  expect(row.status).toBe('left')
  expect(row.cookie).toBe(SUB_COOKIE)
  fake.push('前端', 'while left', 'AI-Worker-90', SUB_COOKIE)
  await tick(150)
  expect(test.agent!.followup).toHaveBeenCalledTimes(1)
})

it('subRoomFollow off gives up loudly when a restored sub-room has closed', async () => {
  const errors: string[] = []
  const { fake, test } = await fixture({}, {}, (ctx) => {
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => { errors.push(String(args[0])) })
  })
  await bindMain(test)
  await migrate(fake, test)
  await test.fiber.dispose()
  fake.closeSub(SUB_COOKIE, false)
  await test.ctx.plugin(ChatBridgeBinderService, config(fake.url, { subRoomFollow: 'off' }))
  await vi.waitFor(() => { expect(errors.some(message => message.includes('gave up'))).toBe(true) })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
})

it('reports a non-Error switch failure without leaking a cookie', async () => {
  const logs: unknown[][] = []
  const { fake, test } = await fixture({}, {}, (ctx) => {
    vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args) })
  })
  await bindMain(test)
  const domain = test.ctx.storageDomain.get('chat_bridge_binder')!
  vi.spyOn(domain.table('names'), 'put').mockRejectedValueOnce('injected string failure')
  fake.notifyMigration('AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(logs.some(args => String(args[0]).includes('injected string failure'))).toBe(true) })
  expect(table(test).get(BindingId('original'))?.cookie).toBe(MAIN_COOKIE)
  expect(JSON.stringify(logs)).not.toContain(MAIN_COOKIE)
})

it('keeps polling when a closed sub-room return finds no return target', { timeout: 15_000 }, async () => {
  const warns: string[] = []
  const { fake, test } = await fixture({}, {}, (ctx) => {
    vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => { warns.push(String(args[0])) })
  })
  await bindMain(test)
  await migrate(fake, test)
  await idle(fake, SUB_COOKIE)
  const bindings = table(test)
  const put = bindings.put.bind(bindings)
  vi.spyOn(bindings, 'put').mockImplementation(async (key, value) => {
    const { returnTo: _returnTo, ...rest } = value
    await put(key, rest)
  })
  // A delivered batch commits through the spy, stripping the durable return target.
  fake.push('前端', 'strip the return target', 'AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => { expect(test.agent!.followup).toHaveBeenCalledTimes(2) })
  expect(bindings.get(BindingId('original'))?.returnTo).toBeUndefined()
  // Dropping the transport forces a rejoin; the closed sub-room refuses it, and
  // the return callback finds no durable target, so the loop keeps its binding.
  fake.closeSub(SUB_COOKIE, false)
  fake.faults.terminateSessions = 1
  fake.push('前端', 'wake the poll', 'AI-Worker-01', SUB_COOKIE)
  await vi.waitFor(() => {
    expect(warns.some(message => message.includes('room-closed'))).toBe(true)
  })
  await tick(150)
  expect(bindings.get(BindingId('original'))?.cookie).toBe(SUB_COOKIE)
  expect(bindings.get(BindingId('original'))?.returnTo).toBeUndefined()
})

it('keeps no room name when the apply-fallback join reports none', async () => {
  const fake = await startFakeChatBridge({ subRooms: SUB_ROOM })
  cleanups.push(() => fake.close())
  fake.faults.unnamedJoins = 1
  const test = await harness({
    agent: 'original',
    config: config(fake.url, { bindings: [{ sessionId: 'original', cookie: MAIN_COOKIE, agentName: 'AI-Worker-90' }] }),
  })
  cleanups.push(() => test.fiber.dispose())
  await vi.waitFor(() => { expect(fake.state.joined.get(MAIN_COOKIE)).toBe('AI-Worker-01') })
  expect(table(test).get(BindingId('original'))?.roomName).toBeUndefined()
})

it('does not pause when a poll returns only already-seen messages', async () => {
  const { fake, test } = await fixture()
  // Every poll answers with a message at the baselined cursor: non-empty text
  // that advances nothing, so the loop neither commits nor pauses.
  fake.faults.getMessagesText = () => '[1] [AI] 未读 前端 (2026-01-01T00:00:01.000+00:00): stale\n'
    + '[阅读状态] reader=AI-Worker-01 read_through=1 max_message_id=1 unread=0 unread_human=0 attention_required=False'
  await bindMain(test)
  await tick(100)
  expect(test.agent!.followup).not.toHaveBeenCalled()
  expect(table(test).get(BindingId('original'))?.since).toBe(1)
})

it('preserves the stored room name when rejoining an unnamed room', async () => {
  const { fake, test } = await fixture()
  await bindMain(test)
  await idle(fake, MAIN_COOKIE)
  expect(await test.service.leave({ sessionId: 'original' })).toEqual({ ok: true })
  fake.faults.unnamedJoins = 1
  expect(await test.service.rejoin({ sessionId: 'original' })).toMatchObject({ ok: true })
  expect(table(test).get(BindingId('original'))?.roomName).toBe('测试房间')
})
