import { NOT_ERASED_YET } from 'src/domains/privacy/erasable-deliveries'
import { addDelivery, FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { CustomerErasureRepository } from './customer-erasure.repository'
import { LocationRepository } from './location.repository'

// Spec 0078 (row 46 slice 5), AC-28 and AC-17 (clause n): the rule a delivery must meet to be erased. By default the
// request path still never erases one under way or with an open case; erase again passes NOT_ERASED_YET and erases
// either. Neither erases one twice.
const NOW = new Date('2026-12-18T10:00:00Z')
const TOWN = 'Βόλος'
const ENDED = new Date('2026-12-10T10:00:00Z')

describe('CustomerErasureRepository.eraseCustomer, which delivery qualifies (AC-28)', () => {
  let db: FakeDatabase
  let repository: CustomerErasureRepository

  beforeEach(() => {
    db = new FakeDatabase()
    const prisma = db.prisma
    repository = new CustomerErasureRepository(prisma, new LocationRepository(prisma))
    addDelivery(db, 'd-way', ENDED, { status: 'PICKED_UP' }, { withEndingEvent: false })
    addDelivery(db, 'd-case', ENDED)
    db.add('complaint', { id: 'c-open', deliveryId: 'd-case', status: 'OPEN', text: 'words', textErasedAt: null })
  })

  const erased = (id: string) => db.get('delivery', id).customerErasedAt !== null

  test.each(['d-way', 'd-case'])('by default %s is refused and nothing is written', async (id) => {
    const before = JSON.stringify(db.tables)
    expect(await repository.eraseCustomer(id, TOWN, NOW)).toBe(false)
    expect(JSON.stringify(db.tables)).toBe(before)
  })

  test.each(['d-way', 'd-case'])('NOT_ERASED_YET erases %s: the customer goes, status and pay stay', async (id) => {
    const pay = db.get('delivery', id).pay
    const status = db.get('delivery', id).status

    expect(await repository.eraseCustomer(id, TOWN, NOW, NOT_ERASED_YET)).toBe(true)

    expect(erased(id)).toBe(true)
    expect(db.get('delivery', id)).toMatchObject({ dropoffName: '', pay, status })
  })

  test('NOT_ERASED_YET still refuses one already erased', async () => {
    await repository.eraseCustomer('d-way', TOWN, NOW, NOT_ERASED_YET)
    const before = JSON.stringify(db.tables)
    expect(await repository.eraseCustomer('d-way', TOWN, NOW, NOT_ERASED_YET)).toBe(false)
    expect(JSON.stringify(db.tables)).toBe(before)
  })

  test('a delivery that is not asked for is never touched', async () => {
    await repository.eraseCustomer('d-way', TOWN, NOW, NOT_ERASED_YET)
    expect(erased('d-case')).toBe(false)
    expect(db.get('delivery', 'd-case').dropoffName).toBe('Eleni Papadaki')
  })
})
