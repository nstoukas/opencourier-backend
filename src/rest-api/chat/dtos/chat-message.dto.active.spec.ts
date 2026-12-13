import { EnumChatSenderKind } from '@prisma/types'
import { CHAT_MESSAGE_INCLUDE, ChatMessageRow } from 'src/persistence/repositories/chat.repository'
import {
  ChatMessageAdminDto,
  ChatMessagePartyDto,
  ChatMessagesPartyDto,
  DISPATCH_SENDER_NAME,
} from './chat-message.dto'

describe('ChatMessage DTOs (spec 0034, AC-5 & AC-6)', () => {
  const createMessageRow = (overrides: Partial<ChatMessageRow> = {}): ChatMessageRow =>
    ({
      id: 'msg-1',
      threadId: 'thread-1',
      senderKind: EnumChatSenderKind.DISPATCH,
      senderUserId: 'user-admin-1',
      body: 'Hello from dispatch',
      deliveryId: null,
      clientMessageId: null,
      createdAt: new Date('2026-11-17T12:00:00.000Z'),
      senderUser: { username: 'dispatch_admin', email: 'admin@opencourier.org' },
      delivery: null,
      ...overrides,
    } as ChatMessageRow)

  describe('AC-5: sender names for admin vs party', () => {
    test('ChatMessagePartyDto shows "Dispatch" for DISPATCH sender and never colleague username or email', () => {
      const row = createMessageRow({
        senderKind: EnumChatSenderKind.DISPATCH,
        senderUser: { username: 'vasilis_admin', email: 'vasilis@opencourier.org', displayName: null },
      })
      const dto = new ChatMessagePartyDto(row, null)

      expect(dto.senderName).toBe(DISPATCH_SENDER_NAME)
      expect(dto.senderName).toBe('Dispatch')
      expect(dto.senderName).not.toContain('vasilis')
      expect(dto.senderName).not.toContain('opencourier.org')
      expect((dto as any).senderUser).toBeUndefined()
    })

    test('ChatMessageAdminDto shows colleague username when present for DISPATCH', () => {
      const row = createMessageRow({
        senderKind: EnumChatSenderKind.DISPATCH,
        senderUser: { username: 'elena_disp', email: 'elena@opencourier.org', displayName: null },
      })
      const dto = new ChatMessageAdminDto(row, 'Rider Nikos')

      expect(dto.senderName).toBe('elena_disp')
    })

    test('ChatMessageAdminDto falls back to colleague email when username is null or empty for DISPATCH', () => {
      const rowWithoutUsername = createMessageRow({
        senderKind: EnumChatSenderKind.DISPATCH,
        senderUser: { username: '', email: 'kostas@opencourier.org', displayName: null },
      })
      const dto = new ChatMessageAdminDto(rowWithoutUsername, 'Rider Nikos')

      expect(dto.senderName).toBe('kostas@opencourier.org')

      const rowWithNullUsername = createMessageRow({
        senderKind: EnumChatSenderKind.DISPATCH,
        senderUser: { username: null as any, email: 'kostas2@opencourier.org', displayName: null },
      })
      const dto2 = new ChatMessageAdminDto(rowWithNullUsername, 'Rider Nikos')
      expect(dto2.senderName).toBe('kostas2@opencourier.org')
    })

    test('ChatMessageAdminDto shows partyName for COURIER and PARTNER', () => {
      const courierRow = createMessageRow({
        senderKind: EnumChatSenderKind.COURIER,
        senderUser: null,
      })
      const partnerRow = createMessageRow({
        senderKind: EnumChatSenderKind.PARTNER,
        senderUser: null,
      })

      expect(new ChatMessageAdminDto(courierRow, 'Nikos Papas').senderName).toBe('Nikos Papas')
      expect(new ChatMessageAdminDto(partnerRow, 'Volos Pizza').senderName).toBe('Volos Pizza')
    })

    test('ChatMessageAdminDto has exact expected keys including clientMessageId (adminweb minor 2)', () => {
      const row = createMessageRow({
        clientMessageId: 'cli-test-1',
        deliveryId: 'del-1',
        delivery: { orderReference: 'ORD-1' } as any,
      })
      const dto = new ChatMessageAdminDto(row, 'Rider Nikos')

      expect(Object.keys(dto).sort()).toEqual([
        'body',
        'clientMessageId',
        'createdAt',
        'deliveryId',
        'id',
        'orderReference',
        'senderKind',
        'senderName',
        'threadId',
      ].sort())
      expect(dto.clientMessageId).toBe('cli-test-1')
    })

    test('ChatMessageAdminDto shows null for SYSTEM line', () => {
      const systemRow = createMessageRow({
        senderKind: EnumChatSenderKind.SYSTEM,
        senderUser: null,
      })
      expect(new ChatMessageAdminDto(systemRow, 'Nikos Papas').senderName).toBeNull()
    })

    test('ChatMessagePartyDto shows null senderName for COURIER, PARTNER, and SYSTEM lines', () => {
      for (const kind of [EnumChatSenderKind.COURIER, EnumChatSenderKind.PARTNER, EnumChatSenderKind.SYSTEM]) {
        const row = createMessageRow({ senderKind: kind })
        const dto = new ChatMessagePartyDto(row, null)
        expect(dto.senderName).toBeNull()
      }
    })
  })

  describe('AC-6: read marks guard (no rider/restaurant reading data, readByDispatch presence)', () => {
    test('readByDispatch appears on COURIER and PARTNER messages and is true when createdAt <= dispatchLastReadAt', () => {
      const readAt = new Date('2026-11-17T12:00:00.000Z')
      const olderMessage = createMessageRow({
        senderKind: EnumChatSenderKind.COURIER,
        createdAt: new Date('2026-11-17T11:59:59.000Z'),
      })
      const exactMessage = createMessageRow({
        senderKind: EnumChatSenderKind.PARTNER,
        createdAt: new Date('2026-11-17T12:00:00.000Z'),
      })

      const dtoOlder = new ChatMessagePartyDto(olderMessage, readAt)
      const dtoExact = new ChatMessagePartyDto(exactMessage, readAt)

      expect(dtoOlder.readByDispatch).toBe(true)
      expect(dtoExact.readByDispatch).toBe(true)
    })

    test('readByDispatch is false on COURIER and PARTNER messages when createdAt > dispatchLastReadAt or readAt is null', () => {
      const readAt = new Date('2026-11-17T12:00:00.000Z')
      const newerMessage = createMessageRow({
        senderKind: EnumChatSenderKind.COURIER,
        createdAt: new Date('2026-11-17T12:00:01.000Z'),
      })
      const unreadMessage = createMessageRow({
        senderKind: EnumChatSenderKind.PARTNER,
        createdAt: new Date('2026-11-17T11:00:00.000Z'),
      })

      const dtoNewer = new ChatMessagePartyDto(newerMessage, readAt)
      const dtoNullRead = new ChatMessagePartyDto(unreadMessage, null)

      expect(dtoNewer.readByDispatch).toBe(false)
      expect(dtoNullRead.readByDispatch).toBe(false)
    })

    test('readByDispatch is ABSENT (not false) on DISPATCH messages', () => {
      const readAt = new Date('2026-11-17T12:00:00.000Z')
      const dispatchRow = createMessageRow({
        senderKind: EnumChatSenderKind.DISPATCH,
        createdAt: new Date('2026-11-17T11:00:00.000Z'),
      })

      const dto = new ChatMessagePartyDto(dispatchRow, readAt)

      expect(dto.readByDispatch).toBeUndefined()
      expect('readByDispatch' in dto).toBe(false)
      expect(Object.keys(dto)).not.toContain('readByDispatch')
    })

    test('readByDispatch is ABSENT (not false) on SYSTEM messages', () => {
      const readAt = new Date('2026-11-17T12:00:00.000Z')
      const systemRow = createMessageRow({
        senderKind: EnumChatSenderKind.SYSTEM,
        createdAt: new Date('2026-11-17T11:00:00.000Z'),
      })

      const dto = new ChatMessagePartyDto(systemRow, readAt)

      expect(dto.readByDispatch).toBeUndefined()
      expect('readByDispatch' in dto).toBe(false)
      expect(Object.keys(dto)).not.toContain('readByDispatch')
    })

    test('GUARD: no courier, partner, or admin DTO has any field about a rider or restaurant reading', () => {
      const row = createMessageRow({
        senderKind: EnumChatSenderKind.COURIER,
        clientMessageId: 'cli-123',
      })
      const partyDto = new ChatMessagePartyDto(row, new Date())
      const adminDto = new ChatMessageAdminDto(row, 'Rider')
      const partyListDto = new ChatMessagesPartyDto([partyDto])

      // Socket payload objects (spec 0034, AC-6)
      const courierSocketPayload = { message: partyDto }
      const dispatchSocketPayload = { threadId: 'thread-1', message: adminDto }
      const courierReadPayload = { dispatchLastReadAt: new Date().toISOString() }
      const dispatchReadPayload = { threadId: 'thread-1', dispatchLastReadAt: new Date().toISOString() }

      const FORBIDDEN_SUBSTRINGS = [
        'riderread',
        'courierread',
        'partnerread',
        'readbyrider',
        'readbycourier',
        'readbypartner',
        'riderseen',
        'courierseen',
        'partnerseen',
        'clientread',
        'userread',
      ]

      for (const obj of [
        partyDto,
        adminDto,
        partyListDto,
        courierSocketPayload,
        dispatchSocketPayload,
        courierReadPayload,
        dispatchReadPayload,
      ]) {
        const keys = Object.keys(obj).map((k) => k.toLowerCase())
        for (const key of keys) {
          for (const forbidden of FORBIDDEN_SUBSTRINGS) {
            expect(key).not.toContain(forbidden)
          }
        }
      }
    })
  })

  // Row 268: the admin view names a dispatch colleague "Name (login)" (spec 0034's login: username, else email);
  // riders and restaurants still read "Dispatch" and nothing else.
  describe('row 268: the dispatch sender\'s display name', () => {
    const named = (senderUser: { username: string | null; email: string | null; displayName: string | null }) =>
      createMessageRow({ senderKind: EnumChatSenderKind.DISPATCH, senderUser } as Partial<ChatMessageRow>)

    test('every message is read with the writer\'s display name', () => {
      expect(CHAT_MESSAGE_INCLUDE.senderUser).toEqual({ select: { username: true, email: true, displayName: true } })
    })

    test('ChatMessageAdminDto: "Name (username)" when a name is set', () => {
      const dto = new ChatMessageAdminDto(
        named({ username: 'elena_disp', email: 'elena@opencourier.org', displayName: 'Elena' }),
        'Rider Nikos'
      )
      expect(dto.senderName).toBe('Elena (elena_disp)')
    })

    test('ChatMessageAdminDto: "Name (email)" when a name is set and there is no username', () => {
      const dto = new ChatMessageAdminDto(
        named({ username: '', email: 'elena@opencourier.org', displayName: 'Elena' }),
        'Rider Nikos'
      )
      expect(dto.senderName).toBe('Elena (elena@opencourier.org)')
    })

    test('ChatMessageAdminDto: a name of only spaces is not set, the login alone', () => {
      const dto = new ChatMessageAdminDto(
        named({ username: 'elena_disp', email: 'elena@opencourier.org', displayName: '   ' }),
        'Rider Nikos'
      )
      expect(dto.senderName).toBe('elena_disp')
    })

    test('ChatMessagePartyDto (riders and restaurants) never carries the name, the username or the email', () => {
      const row = named({ username: 'elena_disp', email: 'elena@opencourier.org', displayName: 'Elena Dispatcher' })
      const json = JSON.stringify(new ChatMessagePartyDto(row, null))

      expect(new ChatMessagePartyDto(row, null).senderName).toBe('Dispatch')
      expect(json).not.toContain('Elena')
      expect(json).not.toContain('elena')
      expect(json).not.toContain('displayName')
    })
  })
})
