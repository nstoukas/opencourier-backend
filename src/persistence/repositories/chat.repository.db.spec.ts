import { searchWords } from 'src/rest-api/common/search-fold'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addChatMessage, addDelivery, addRestaurant, addRider, NOW } from '../test-rows.spec'
import { ChatRepository } from './chat.repository'

// Row 396 & spec 0080: the Messages search on a real Postgres. A rider's or restaurant's name is found in the other
// script too, by the key row 261 built, worked out here by the database itself.
describe('ChatRepository.findThreadIdsMatching on a real Postgres (row 396)', () => {
  const database = freshDatabase()

  const riderThread = async (prisma: PrismaService, firstName: string, lastName: string, phoneNumber?: string) => {
    const rider = await addRider(prisma, { firstName, lastName, phoneNumber })
    const thread = await prisma.chatThread.create({ data: { courierId: rider.id, lastMessageAt: NOW } })
    return thread.id
  }
  const restaurantThread = async (prisma: PrismaService, name: string) => {
    const partner = await addRestaurant(prisma, { name })
    const thread = await prisma.chatThread.create({ data: { partnerId: partner.id, lastMessageAt: NOW } })
    return thread.id
  }
  // As the service calls it: the typed text made into folded words.
  const find = (typed: string) => new ChatRepository(database.prisma).findThreadIdsMatching(searchWords(typed))

  test('finds a rider whose name is in the other script, both ways', async () => {
    const { prisma } = database
    const laura = await riderThread(prisma, 'Laura', 'Rossi')
    const sofia = await riderThread(prisma, 'Σοφία', 'Νικολάου')

    expect(await find('λαουρα')).toEqual([laura])
    expect(await find('Λάουρα')).toEqual([laura])
    expect(await find('sofia')).toEqual([sofia])
    expect(await find('nikolaou')).toEqual([sofia])
  })

  test('finds a restaurant whose name is in the other script, both ways', async () => {
    const { prisma } = database
    const greek = await restaurantThread(prisma, 'Το Στέκι')
    const latin = await restaurantThread(prisma, 'Pizza Nosh')

    expect(await find('steki')).toEqual([greek])
    expect(await find('πιτζα')).toEqual([])
    expect(await find('νοσ')).toEqual([latin])
  })

  test('every word must match, each in whichever script', async () => {
    const { prisma } = database
    const sofia = await riderThread(prisma, 'Σοφία', 'Νικολάου')
    await riderThread(prisma, 'Σοφία', 'Παππά')

    expect(await find('sofia nikolaou')).toEqual([sofia])
    expect(await find('sofia rossi')).toEqual([])
  })

  test('a LIKE wildcard in the search is only a character', async () => {
    const { prisma } = database
    await riderThread(prisma, 'Laura', 'Rossi')
    const percent = await restaurantThread(prisma, '100% Souvlaki')

    expect(await find('%')).toEqual([percent])
    expect(await find('_')).toEqual([])
    expect(await find('λα%ρα')).toEqual([])
    expect(await find('la_ra')).toEqual([])
  })

  test('digits have no other script: they match the phone as written, doubled ones not made single', async () => {
    const { prisma } = database
    const thread = await riderThread(prisma, 'Laura', 'Rossi', '+306911223344')

    expect(await find('6911223344')).toEqual([thread])
    expect(await find('6912345')).toEqual([])
    expect(await find('61234')).toEqual([])
  })

  test('does not find names that only look alike', async () => {
    const { prisma } = database
    await riderThread(prisma, 'Laura', 'Rossi')
    await restaurantThread(prisma, 'Το Στέκι')

    expect(await find('μαρια')).toEqual([])
    expect(await find('kostas')).toEqual([])
  })

  test("still finds a thread by a tagged order's reference, a printed # in front included", async () => {
    const { prisma } = database
    const thread = await riderThread(prisma, 'Laura', 'Rossi')
    const delivery = await addDelivery(prisma, { orderReference: 'ORD-77' })
    await addChatMessage(prisma, { threadId: thread, deliveryId: delivery.id, body: 'hello' })

    expect(await find('#ORD-77')).toEqual([thread])
  })

  test('leaves out a thread with no message left', async () => {
    const { prisma } = database
    const rider = await addRider(prisma, { firstName: 'Laura' })
    await prisma.chatThread.create({ data: { courierId: rider.id } })

    expect(await find('λαουρα')).toEqual([])
  })
})
