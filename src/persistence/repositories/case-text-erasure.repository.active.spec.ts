import { FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { CaseTextErasureRepository } from './case-text-erasure.repository'

// Spec 0078 (row 46 slice 5), AC-28: the two methods erase again uses to reach every case of one delivery, open or
// closed. On the fake database of privacy-fixtures.spec.ts: the question is always "what is left in the rows?".
const NOW = new Date('2026-12-18T10:00:00Z')
const EARLIER = new Date('2026-12-01T10:00:00Z')

describe('CaseTextErasureRepository, every case of one delivery (AC-28)', () => {
  let db: FakeDatabase
  let repository: CaseTextErasureRepository

  beforeEach(() => {
    db = new FakeDatabase()
    repository = new CaseTextErasureRepository(db.prisma)
  })

  const addComplaint = (id: string, deliveryId: string, textErasedAt: Date | null = null) =>
    db.add('complaint', { id, deliveryId, status: 'OPEN', text: 'words', photoKey: `photo-${id}`, textErasedAt })

  describe('findComplaintsOf', () => {
    test('lists the complaints of that delivery only, open or closed, in id order, with their photo key', async () => {
      addComplaint('c-b', 'd-1')
      addComplaint('c-a', 'd-1')
      addComplaint('c-other', 'd-2')
      db.get('complaint', 'c-a').status = 'DECIDED'

      expect(await repository.findComplaintsOf('d-1')).toEqual([
        { id: 'c-a', photoKey: 'photo-c-a' },
        { id: 'c-b', photoKey: 'photo-c-b' },
      ])
    })

    test('leaves out a complaint whose words are already erased', async () => {
      addComplaint('c-done', 'd-1', EARLIER)
      addComplaint('c-todo', 'd-1')

      expect((await repository.findComplaintsOf('d-1')).map((c) => c.id)).toEqual(['c-todo'])
    })
  })

  describe('eraseEveryCaseOf', () => {
    // One open case of each kind with its words, on the delivery, and on another delivery that must stay as it is.
    const addOneOfEach = (deliveryId: string) => {
      const row = { deliveryId, textErasedAt: null, status: 'OPEN' }
      db.add('reviewRequest', { id: `review-${deliveryId}`, ...row, note: 'a note', answer: 'an answer' })
      db.add('deliveryRemovalRequest', { id: `removal-${deliveryId}`, ...row, note: 'a note', decisionNote: 'why' })
      db.add('splitRequest', { id: `split-${deliveryId}`, ...row, adminNote: 'a note' })
      db.add('deliveryIssue', { id: `issue-${deliveryId}`, ...row, note: 'a note' })
      db.add('productReport', { id: `report-${deliveryId}`, ...row, note: 'a note', resolution: 'fixed' })
      db.add('sosIncident', { id: `sos-${deliveryId}`, ...row, note: 'a note' })
    }

    test('blanks the words of all six kinds of case, open ones too, and marks when', async () => {
      addOneOfEach('d-1')
      await repository.eraseEveryCaseOf('d-1', NOW)

      expect(db.get('reviewRequest', 'review-d-1')).toMatchObject({ note: '', answer: null, textErasedAt: NOW })
      expect(db.get('deliveryRemovalRequest', 'removal-d-1')).toMatchObject({
        note: null,
        decisionNote: null,
        textErasedAt: NOW,
      })
      expect(db.get('splitRequest', 'split-d-1')).toMatchObject({ adminNote: null, textErasedAt: NOW })
      expect(db.get('deliveryIssue', 'issue-d-1')).toMatchObject({ note: null, textErasedAt: NOW })
      expect(db.get('productReport', 'report-d-1')).toMatchObject({ note: null, resolution: null, textErasedAt: NOW })
      expect(db.get('sosIncident', 'sos-d-1')).toMatchObject({ note: null, textErasedAt: NOW })
      // Status stays: only the words go.
      expect(db.get('reviewRequest', 'review-d-1').status).toBe('OPEN')
    })

    test('touches no other delivery', async () => {
      addOneOfEach('d-1')
      addOneOfEach('d-2')
      const before = JSON.stringify([db.get('reviewRequest', 'review-d-2'), db.get('sosIncident', 'sos-d-2')])

      await repository.eraseEveryCaseOf('d-1', NOW)

      expect(JSON.stringify([db.get('reviewRequest', 'review-d-2'), db.get('sosIncident', 'sos-d-2')])).toBe(before)
    })

    test('a case already erased keeps the time it was erased, and complaints are left for their photos', async () => {
      addOneOfEach('d-1')
      Object.assign(db.get('sosIncident', 'sos-d-1'), { note: null, textErasedAt: EARLIER })
      addComplaint('c-1', 'd-1')

      await repository.eraseEveryCaseOf('d-1', NOW)

      expect(db.get('sosIncident', 'sos-d-1').textErasedAt).toEqual(EARLIER)
      expect(db.get('complaint', 'c-1')).toMatchObject({ text: 'words', photoKey: 'photo-c-1', textErasedAt: null })
    })
  })
})
