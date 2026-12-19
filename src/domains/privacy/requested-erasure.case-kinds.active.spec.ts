import { addCustomer, ADMIN, daysAgo, NOW, openRequest, requestWorld, RequestWorld } from './data-request-fixtures.spec'

// Spec 0078 (row 46 slice 5), AC-17: a customer's request erases the words of every kind of closed case on their
// deliveries, and leaves an open one's words. The real RequestedErasureService on the fake database. data-request-erase
// covers complaints and event notes; this covers the other six kinds, one by one, so leaving one out fails here.
//
// d-ended: delivered, a closed case of each kind (its words must go). d-case: an open case of each kind (its words
// stay, and the delivery waits). d-other: another person's closed case of each kind (untouched).

const KINDS = [
  {
    table: 'reviewRequest',
    field: 'note',
    closed: { status: 'ANSWERED', answeredAt: daysAgo(3), withdrawnAt: null, createdAt: daysAgo(6) },
    open: { status: 'OPEN', answeredAt: null, withdrawnAt: null, createdAt: daysAgo(1) },
  },
  {
    table: 'deliveryRemovalRequest',
    field: 'note',
    closed: { status: 'APPROVED', decidedAt: daysAgo(3), createdAt: daysAgo(6) },
    open: { status: 'OPEN', decidedAt: null, createdAt: daysAgo(1) },
  },
  {
    table: 'splitRequest',
    field: 'adminNote',
    closed: { status: 'CONFIRMED', answeredAt: daysAgo(3), createdAt: daysAgo(6) },
    open: { status: 'OPEN', answeredAt: null, createdAt: daysAgo(1) },
  },
  { table: 'deliveryIssue', field: 'note', closed: { handledAt: daysAgo(3) }, open: { handledAt: null } },
  {
    table: 'productReport',
    field: 'note',
    closed: { resolvedAt: daysAgo(3), resolution: 'closed words' },
    open: { resolvedAt: null, resolution: null },
  },
  { table: 'sosIncident', field: 'note', closed: { closedAt: daysAgo(3) }, open: { closedAt: null } },
]

describe('A request erases the words of every kind of closed case (spec 0078, AC-17)', () => {
  let world: RequestWorld

  beforeEach(async () => {
    world = requestWorld()
    addCustomer(world)
    for (const { table, field, closed, open } of KINDS) {
      world.db.add(table, {
        id: `closed-ended-${table}`,
        deliveryId: 'd-ended',
        [field]: 'Eleni closed words',
        textErasedAt: null,
        ...closed,
      })
      world.db.add(table, {
        id: `open-case-${table}`,
        deliveryId: 'd-case',
        [field]: 'Eleni open words',
        textErasedAt: null,
        ...open,
      })
      world.db.add(table, {
        id: `closed-other-${table}`,
        deliveryId: 'd-other',
        [field]: 'John closed words',
        textErasedAt: null,
        ...closed,
      })
    }
    const id = await openRequest(world, { confirmed: true })
    await world.service.erase(id, true, ADMIN, NOW)
  })

  test.each(KINDS)(
    '$table: the closed case of the erased delivery loses its words, and says when',
    ({ table, field }) => {
      const row = world.db.get(table, `closed-ended-${table}`)
      expect(JSON.stringify(row)).not.toContain('Eleni')
      expect(row[field]).not.toBe('Eleni closed words')
      expect(row.textErasedAt).toEqual(NOW)
    }
  )

  test.each(KINDS)(
    "$table: an open case keeps its words, and so does another person's closed case",
    ({ table, field }) => {
      expect(world.db.get(table, `open-case-${table}`)).toMatchObject({
        [field]: 'Eleni open words',
        textErasedAt: null,
      })
      expect(world.db.get(table, `closed-other-${table}`)).toMatchObject({
        [field]: 'John closed words',
        textErasedAt: null,
      })
    }
  )
})
