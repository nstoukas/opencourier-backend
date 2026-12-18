import { FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { DataSubjectRepository } from './data-subject.repository'

// Spec 0078 (row 46 slice 5), AC-28: the answers erase again reads from the data subject repository. A saved customer
// is "erased" only if it was there; a rider or a restaurant still in the system is answered, not erased, and the
// callback that would write the request's record never runs for it.
const NOW = new Date('2026-12-18T10:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000

describe('DataSubjectRepository (AC-28)', () => {
  let db: FakeDatabase
  let repository: DataSubjectRepository

  beforeEach(() => {
    db = new FakeDatabase()
    repository = new DataSubjectRepository(db.prisma)
  })

  test('deleteSavedCustomer answers true when it deleted one, false when it was gone, and deletes only that one', async () => {
    db.add('savedCustomer', { id: 'sc-1', partnerId: 'p-1' })
    db.add('savedCustomer', { id: 'sc-2', partnerId: 'p-1' })

    expect(await repository.deleteSavedCustomer('sc-1')).toBe(true)
    expect(await repository.deleteSavedCustomer('sc-1')).toBe(false)
    expect(db.has('savedCustomer', 'sc-2')).toBe(true)
  })

  describe('eraseRiderNow', () => {
    const addRider = (id: string, deactivatedAt: Date | null) => {
      db.add('user', {
        id: `user-${id}`,
        role: ['COURIER'],
        email: 'a@b.gr',
        username: id,
        password: 'hash',
        credentialsChangedAt: null,
      })
      db.add('courier', { id, userId: `user-${id}`, deactivatedAt })
    }

    test("'MISSING' for a rider that is not there, and the callback does not run", async () => {
      const callback = jest.fn()
      expect(await repository.eraseRiderNow('nobody', NOW, callback)).toBe('MISSING')
      expect(callback).not.toHaveBeenCalled()
    })

    test("'ACTIVE' for a rider who has not been deactivated: nothing is erased, the callback does not run", async () => {
      addRider('r-1', null)
      const callback = jest.fn()
      expect(await repository.eraseRiderNow('r-1', NOW, callback)).toBe('ACTIVE')
      expect(callback).not.toHaveBeenCalled()
      expect(db.get('user', 'user-r-1').email).toBe('a@b.gr')
    })

    test('a deactivated rider is erased and the callback runs once, with the counts', async () => {
      addRider('r-1', new Date(NOW.getTime() - DAY_MS))
      const callback = jest.fn().mockResolvedValue(undefined)

      const answer = await repository.eraseRiderNow('r-1', NOW, callback)

      expect(answer).toMatchObject({ login: 1 })
      expect(callback).toHaveBeenCalledTimes(1)
      expect(db.get('user', 'user-r-1').email).toBeNull()
    })
  })

  describe('eraseRestaurantNow', () => {
    const addRestaurant = (id: string, disabledAt: Date | null) => {
      db.add('user', {
        id: `user-${id}`,
        role: ['PARTNER'],
        email: 'a@b.gr',
        username: null,
        password: 'hash',
        credentialsChangedAt: null,
      })
      db.add('partner', { id, userId: `user-${id}`, disabledAt, phoneNumber: '+30', webhookUrl: 'https://x.example' })
    }

    test("'MISSING' for a restaurant that is not there", async () => {
      expect(await repository.eraseRestaurantNow('nobody', NOW, jest.fn())).toBe('MISSING')
    })

    test("'OPEN' for one not disabled: nothing is erased, the callback does not run", async () => {
      addRestaurant('p-1', null)
      const callback = jest.fn()
      expect(await repository.eraseRestaurantNow('p-1', NOW, callback)).toBe('OPEN')
      expect(callback).not.toHaveBeenCalled()
      expect(db.get('partner', 'p-1').webhookUrl).toBe('https://x.example')
    })

    test('a disabled restaurant is erased and the callback runs once', async () => {
      addRestaurant('p-1', new Date(NOW.getTime() - DAY_MS))
      const callback = jest.fn().mockResolvedValue(undefined)

      expect(await repository.eraseRestaurantNow('p-1', NOW, callback)).toMatchObject({ login: 1 })

      expect(callback).toHaveBeenCalledTimes(1)
      expect(db.get('partner', 'p-1')).toMatchObject({ phoneNumber: null, webhookUrl: null })
    })
  })
})
