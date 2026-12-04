/**
 * Sub-room notice recognition for the binder's automatic rebind. The
 * chat-bridge server writes migration and close notices under the reserved
 * sender 系统, which no member can claim; the prefixes and the leading
 * `room_id=` field are the frozen chat-bridge 1.3.0 notice wording. The
 * close summary a parent room receives shares the close prefix but names
 * the sub-room in parentheses instead, so it never parses as a return.
 *
 * @module
 */

import type { BridgeMessage } from './types.ts'

/** Reserved sender the chat-bridge server uses for system notices. */
export const SYSTEM_SENDER = '系统'

/** Migration notice addressed to the pulled member in its main room. */
const MIGRATION = /^\[小房间迁移\] room_id=(\S+)/

/** Close notice inside the sub-room; the trailing room_id names the main room to return to. */
const CLOSE = /^\[小房间已结束\].* room_id=(\S+)/

/** One rebind instruction parsed from a system notice. */
export type SubRoomNotice =
  | { readonly kind: 'enter'; readonly roomId: string }
  | { readonly kind: 'return'; readonly parentRoomId: string }

/**
 * Find the first sub-room notice that applies to one binding.
 * @param messages - Polled messages above the committed cursor, in wire order.
 * @param parentRoomId - Room id of the stored return target while the binding watches a sub-room; undefined in a main room.
 * @returns The rebind instruction, or undefined when no notice applies: migration only fires in a main room,
 * and a return only when the named room is the stored return target.
 */
export function detectSubRoomNotice(
  messages: readonly BridgeMessage[],
  parentRoomId: string | undefined,
): SubRoomNotice | undefined {
  for (const message of messages) {
    if (message.sender !== SYSTEM_SENDER) continue
    if (parentRoomId === undefined) {
      const roomId = MIGRATION.exec(message.body)?.[1]
      if (roomId !== undefined) return { kind: 'enter', roomId }
    } else {
      const roomId = CLOSE.exec(message.body)?.[1]
      if (roomId !== undefined && roomId === parentRoomId) return { kind: 'return', parentRoomId: roomId }
    }
  }
  return undefined
}
