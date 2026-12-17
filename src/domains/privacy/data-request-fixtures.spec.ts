import { EnumChatSenderKind } from '@prisma/types'
import { ChatDomainService } from 'src/domains/chat/chat.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { eventText } from 'src/domains/delivery-event/event-text'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { ChatMessageRow, ChatRepository, ChatThreadRow } from 'src/persistence/repositories/chat.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataCopyRepository } from 'src/persistence/repositories/data-copy.repository'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { DataRequestService } from './data-request.service'
import { addDelivery, addEvent, addressRow, FakeDatabase, Row } from './privacy-fixtures.spec'
import { RequestedErasureService } from './requested-erasure.service'

// Test fixtures for spec 0078 slice 3 (AC-13 to AC-20), with no test of their own: Jest runs only `*.active.spec.ts`.
// The real DataRequestService, its repositories and the real RequestedErasureService, all on the fake database of
// privacy-fixtures.spec.ts. Only the chat's storage, the photo store and the live connection are stood in for.

// 17 December 2026, 10:00 in Athens.
export const NOW = new Date('2026-12-17T08:00:00Z')
export const DAY_MS = 24 * 60 * 60 * 1000
export const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS)

// One customer's phone in its stored form, and the spellings restaurants type it in.
export const PHONE = '+306912345678'
export const SPELLINGS = ['6912345678', '+30 691 234 5678', '0030 6912345678']
// Another person: a US number that ends in the same 10 digits.
export const OTHER_COUNTRY = '+1 691 234 5678'

export const ADMIN = 'admin-1'
export const OTHER_ADMIN = 'admin-2'

// A chat store that keeps lines the way the real one does: one per thread and client id (a unique index).
export class FakeChatStore {
  messages: ChatMessageRow[] = []
  // A partner whose line can't be written, to play a run cut off before the restaurant heard.
  failFor: string | null = null

  thread(partnerId: string): ChatThreadRow {
    return {
      id: `thread-${partnerId}`,
      courierId: null,
      partnerId,
      lastMessageAt: null,
      dispatchLastReadAt: null,
      createdAt: NOW,
      courier: null,
      partner: { id: partnerId, userId: `user-${partnerId}`, name: 'A restaurant', phoneNumber: null },
    } as unknown as ChatThreadRow
  }

  linesOf(partnerId: string): ChatMessageRow[] {
    return this.messages.filter((message) => message.threadId === `thread-${partnerId}`)
  }

  get repository(): ChatRepository {
    return {
      findOrCreateThread: async ({ partnerId }: { partnerId: string }) => this.thread(partnerId),
      createMessage: async (input: {
        threadId: string
        senderKind: EnumChatSenderKind
        senderUserId: string | null
        body: string
        deliveryId: string | null
        clientMessageId: string | null
      }) => {
        if (this.failFor && input.threadId === `thread-${this.failFor}`) throw new Error('the chat went away')
        const existing = this.messages.find(
          (message) => message.threadId === input.threadId && message.clientMessageId === input.clientMessageId
        )
        if (existing && input.clientMessageId !== null) return { message: existing, created: false }
        const message = {
          ...input,
          id: `message-${this.messages.length + 1}`,
          createdAt: NOW,
          senderUser: null,
          delivery: null,
        } as unknown as ChatMessageRow
        this.messages.push(message)
        return { message, created: true }
      },
    } as unknown as ChatRepository
  }
}

export interface RequestWorld {
  db: FakeDatabase
  service: DataRequestService
  erasure: RequestedErasureService
  requests: DataRequestRepository
  subjects: DataSubjectRepository
  chat: FakeChatStore
  sent: jest.Mock
  // The photo keys deleted from storage, and whether the complaint still named the photo at that moment.
  photosDeleted: { key: string; stillNamed: boolean }[]
  copies: jest.Mocked<Pick<DataCopyRepository, 'customerCopy' | 'riderCopy' | 'restaurantCopy'>>
}

export function requestWorld(copies?: RequestWorld['copies']): RequestWorld {
  const db = new FakeDatabase()
  const prisma = db.prisma
  const settings = {
    instanceConfig: {
      getTownName: async () => 'Βόλος',
      getDetails: async () => ({ name: 'Volos Riders Co-op' }),
    },
  } as unknown as ConfigDomainService
  const chat = new FakeChatStore()
  const sent = jest.fn()
  const dispatcher = { sendChatMessageToDispatch: sent, sendChatMessageToCourier: jest.fn() }
  const chatService = new ChatDomainService(
    chat.repository,
    settings,
    dispatcher as unknown as WebsocketDispatcher,
    {} as OfferPushService
  )
  const photosDeleted: RequestWorld['photosDeleted'] = []
  const storage = {
    delete: async (key: string) => {
      const named = (db.tables.complaint ?? []).some((complaint) => complaint.photoKey === key)
      photosDeleted.push({ key, stillNamed: named })
    },
  } as unknown as StorageProvider
  const requests = new DataRequestRepository(prisma)
  const subjects = new DataSubjectRepository(prisma)
  const erasure = new RequestedErasureService(
    requests,
    subjects,
    new CustomerErasureRepository(prisma, new LocationRepository(prisma)),
    new CaseTextErasureRepository(prisma),
    settings,
    chatService,
    storage
  )
  const copyRepository = copies ?? {
    customerCopy: jest.fn(),
    riderCopy: jest.fn(),
    restaurantCopy: jest.fn(),
  }
  const service = new DataRequestService(
    requests,
    subjects,
    erasure,
    copyRepository as unknown as DataCopyRepository,
    settings
  )
  addPeople(db)
  return { db, service, erasure, requests, subjects, chat, sent, photosDeleted, copies: copyRepository }
}

// Two admins, two restaurants with logins (one reads Greek, one English), and a rider.
function addPeople(db: FakeDatabase): void {
  for (const id of [ADMIN, OTHER_ADMIN]) {
    db.add('user', { id, role: ['ADMIN'], email: `${id}@coop.gr`, username: null, displayName: null, language: 'el' })
  }
  db.add('user', { id: 'user-partner-1', role: ['PARTNER'], email: 'nosh@example.gr', language: 'el' })
  db.add('user', { id: 'user-partner-2', role: ['PARTNER'], email: 'grill@example.gr', language: 'en' })
  db.add('location', addressRow('restaurant-2', { formattedAddress: 'Kartali 5, Volos', area: 'Κέντρο' }))
  db.add('partner', {
    id: 'partner-2',
    name: 'Grill House',
    userId: 'user-partner-2',
    pickupLocationId: 'restaurant-2',
    disabledAt: null,
  })
}

export function savedCustomer(db: FakeDatabase, id: string, partnerId: string, phone: string): Row {
  return db.add('savedCustomer', {
    id,
    partnerId,
    name: 'Eleni Papadaki',
    phone,
    formattedAddress: 'Iasonos 12, Volos 38221',
    floor: 'Third floor',
    doorbell: 'PAPADAKI',
    notes: 'Ring twice',
    createdAt: daysAgo(100),
    lastUsedAt: daysAgo(3),
  })
}

export function complaint(db: FakeDatabase, id: string, deliveryId: string, extra: Partial<Row> = {}): Row {
  return db.add('complaint', {
    id,
    deliveryId,
    about: 'CUSTOMER',
    status: 'DECIDED',
    finding: 'NOT_UPHELD',
    text: 'Eleni shouted at the rider',
    riderReply: 'She was upset about the wait',
    outcome: 'Talked to the restaurant',
    withdrawnReason: null,
    photoKey: null,
    decidedAt: daysAgo(2),
    withdrawnAt: null,
    createdAt: daysAgo(5),
    textErasedAt: null,
    ...extra,
  })
}

// A note written on a delivery's event, the kind AC-7 erases.
export function eventNote(db: FakeDatabase, id: string, deliveryId: string, note: string): Row {
  return addEvent(db, id, deliveryId, daysAgo(4), {
    type: 'CANCELED',
    courierId: 'rider-1',
    ...eventText('REASSIGNED_WITH_NOTE', {
      droppedCourierId: 'rider-1',
      newCourierId: 'rider-2',
      policy: 'FULL_COMPENSATION',
      amount: 307,
      currency: 'EUR',
      note,
      awardId: `award-${id}`,
    }),
  })
}

// One customer (PHONE) as restaurants typed them, and one other person with the same last digits:
// - d-ended, d-ended-2: delivered, each in another spelling; d-ended has a closed complaint with a photo, a closed
//   complaint about the rider, and a note on an event;
// - d-way: still under way; d-case: delivered, with an open complaint;
// - q-unused: a quote nobody ordered from; every delivery's own quote is used;
// - sc-1 at partner-1 (Greek), sc-2 at partner-2 (English);
// - d-other, its quote and sc-us: the other person, with a closed complaint and a note of their own.
export function addCustomer(world: RequestWorld): void {
  const { db } = world
  addDelivery(db, 'd-ended', daysAgo(10), { dropoffPhoneNumber: SPELLINGS[0], createdAt: daysAgo(10) })
  Object.assign(db.get('partner', 'partner-1'), { userId: 'user-partner-1', disabledAt: null })
  addDelivery(db, 'd-ended-2', daysAgo(9), { dropoffPhoneNumber: SPELLINGS[2] })
  addDelivery(
    db,
    'd-way',
    daysAgo(0),
    { status: 'PICKED_UP', dropoffPhoneNumber: SPELLINGS[1] },
    { withEndingEvent: false }
  )
  addDelivery(db, 'd-case', daysAgo(6), { dropoffPhoneNumber: PHONE })
  addDelivery(db, 'd-other', daysAgo(8), { dropoffPhoneNumber: OTHER_COUNTRY, dropoffName: 'John Smith' })
  Object.assign(db.get('deliveryQuote', 'quote-d-other'), {
    dropoffPhoneNumber: OTHER_COUNTRY,
    dropoffName: 'John Smith',
  })
  db.add('location', addressRow('door-q-unused'))
  db.add('deliveryQuote', {
    id: 'q-unused',
    dropoffName: 'Eleni P.',
    dropoffPhoneNumber: SPELLINGS[1],
    pickupLocationId: 'restaurant',
    dropoffLocationId: 'door-q-unused',
    baseFee: 200,
    distanceFee: 150,
  })
  savedCustomer(db, 'sc-1', 'partner-1', PHONE)
  savedCustomer(db, 'sc-2', 'partner-2', PHONE)
  savedCustomer(db, 'sc-us', 'partner-1', '+16912345678')
  complaint(db, 'c-closed', 'd-ended', { photoKey: 'complaints/c-closed.jpg' })
  complaint(db, 'c-rider', 'd-ended', { about: 'RIDER', text: 'Eleni says the rider was late' })
  complaint(db, 'c-open', 'd-case', { status: 'OPEN', finding: null, outcome: null, decidedAt: null })
  complaint(db, 'c-other', 'd-other', { text: 'John was kind' })
  eventNote(db, 'n-ended', 'd-ended', 'Eleni asked for the side door')
  eventNote(db, 'n-other', 'd-other', 'John asked for the back door')
}

// Opens a request the way the admin page does, and confirms who is asking when asked to.
export async function openRequest(
  world: RequestWorld,
  input: { kind?: string; phone?: string; courierId?: string; partnerId?: string; confirmed?: boolean } = {}
): Promise<string> {
  const subjectKind = input.courierId ? 'RIDER' : input.partnerId ? 'RESTAURANT' : 'CUSTOMER'
  const request = await world.service.open(
    {
      kind: (input.kind ?? 'ERASURE') as never,
      subjectKind: subjectKind as never,
      phone: subjectKind === 'CUSTOMER' ? input.phone ?? PHONE : undefined,
      courierId: input.courierId,
      partnerId: input.partnerId,
      receivedDay: '2026-12-15',
    },
    ADMIN,
    NOW
  )
  if (input.confirmed) await world.service.confirmIdentity(request.id, ADMIN, NOW)
  return request.id
}

export const actionsOf = (world: RequestWorld, requestId: string) =>
  (world.db.tables.dataRequestAction ?? []).filter((action) => action.requestId === requestId)

export const recordsOf = (world: RequestWorld, requestId: string) =>
  (world.db.tables.erasedRecord ?? []).filter((record) => record.requestId === requestId)
