import { noteBehindFloorLine, sellerNoteAfterEdit } from './dropoff-notes'

// Row 266: a restaurant's edit sends only `dropoffNotes` (admin's text: the order's own "Floor: · Doorbell:" line, a
// line break, then the note). The rider's job card shows `dropoffSellerNotes`, so the edit must write the edited note,
// without that line, to the rider's copy. Pure functions, tested alone.
describe('dropoff notes: an edited note reaches the rider (Row 266)', () => {
  // An order as request-web makes it: floor 3, the admin text with the floor line, the rider's copy the note alone.
  const order = (overrides: Partial<Parameters<typeof sellerNoteAfterEdit>[0]> = {}) => ({
    dropoffFloor: '3',
    dropoffDoorbell: null,
    dropoffNotes: 'Floor: 3\nRing twice',
    dropoffSellerNotes: 'Ring twice',
    ...overrides,
  })

  describe("point 2: admin's floor and doorbell line is kept apart from the rider's note", () => {
    it('order with floor 3: "Floor: 3\\nRing twice" edited to "Floor: 3\\nRing once" writes "Ring once"', () => {
      expect(sellerNoteAfterEdit(order(), 'Floor: 3\nRing once')).toBe('Ring once')
    })

    it('pins the exact line request-web makes for floor and doorbell: "Floor: 3 · Doorbell: Papadopoulou"', () => {
      const both = { dropoffFloor: '3', dropoffDoorbell: 'Papadopoulou' }
      expect(noteBehindFloorLine('Floor: 3 · Doorbell: Papadopoulou\nRing twice', both)).toEqual({
        note: 'Ring twice',
        hadLine: true,
      })
      expect(
        sellerNoteAfterEdit(
          order({ ...both, dropoffNotes: 'Floor: 3 · Doorbell: Papadopoulou\nRing twice' }),
          'Floor: 3 · Doorbell: Papadopoulou\nRing once'
        )
      ).toBe('Ring once')
    })

    it('a doorbell alone makes the line "Doorbell: Papadopoulou", which comes off', () => {
      const doorbellOnly = { dropoffFloor: null, dropoffDoorbell: 'Papadopoulou' }
      expect(noteBehindFloorLine('Doorbell: Papadopoulou\nRing twice', doorbellOnly)).toEqual({
        note: 'Ring twice',
        hadLine: true,
      })
    })

    it('an edit that clears the note (the line alone is sent) writes an empty rider note', () => {
      expect(sellerNoteAfterEdit(order(), 'Floor: 3')).toBe('')
    })
  })

  describe('point 3: an edit that leaves the note out leaves the rider note as it is', () => {
    it('answers undefined (Prisma leaves the column) when the note is not sent', () => {
      expect(sellerNoteAfterEdit(order(), undefined)).toBeUndefined()
    })
  })

  describe("point 4: two notes that differed before the edit: the rider's own note stays", () => {
    it('rider copy "Leave at desk", admin text "Call me": an edit of the admin text answers undefined', () => {
      const apart = order({ dropoffFloor: null, dropoffNotes: 'Call me', dropoffSellerNotes: 'Leave at desk' })
      expect(sellerNoteAfterEdit(apart, 'Call me twice')).toBeUndefined()
    })

    it('behind a floor line too: rider copy differs from the note behind the line, answers undefined', () => {
      const apart = order({ dropoffNotes: 'Floor: 3\nCall me', dropoffSellerNotes: 'Leave at desk' })
      expect(sellerNoteAfterEdit(apart, 'Floor: 3\nCall me twice')).toBeUndefined()
    })
  })

  describe("point 6 (ruling, Major): only the order's own exact line comes off; a differing line reaches the rider", () => {
    it('order with floor 3, restaurant corrects the line by hand to "Floor: 4": the rider gets it as written', () => {
      expect(sellerNoteAfterEdit(order(), 'Floor: 4\nRing once')).toBe('Floor: 4\nRing once')
    })

    it('a corrected floor with the note unchanged still reaches the rider: "Floor: 4\\nRing twice"', () => {
      expect(sellerNoteAfterEdit(order(), 'Floor: 4\nRing twice')).toBe('Floor: 4\nRing twice')
    })

    it('a note that merely starts with "Doorbell: " on an order with a floor is kept whole', () => {
      expect(
        noteBehindFloorLine('Doorbell: broken, please knock\nThanks', { dropoffFloor: '3', dropoffDoorbell: null })
      ).toEqual({
        note: 'Doorbell: broken, please knock\nThanks',
        hadLine: false,
      })
      expect(sellerNoteAfterEdit(order(), 'Doorbell: broken, please knock')).toBe('Doorbell: broken, please knock')
    })
  })

  describe("point 7 (ruling, Minor): the rider's copy takes the edited note whole, never cut", () => {
    it('a sent note longer than 255 characters is answered whole (the database refuses it, never a shortened note)', () => {
      const long = 'x'.repeat(300)
      const noFloor = order({ dropoffFloor: null, dropoffNotes: 'Ring twice', dropoffSellerNotes: 'Ring twice' })
      const written = sellerNoteAfterEdit(noFloor, long)
      expect(written).toBe(long)
      expect(written).toHaveLength(300)
    })

    it('a long note behind the line is written in full, not cut to any room', () => {
      const note = 'y'.repeat(246)
      expect(sellerNoteAfterEdit(order(), `Floor: 3\n${note}`)).toBe(note)
    })

    it("a shortened note sent back unchanged (another field was edited) keeps the rider's longer copy", () => {
      // request-web cut the note to fit behind the line; the rider's copy kept it all.
      const shortened = order({ dropoffNotes: 'Floor: 3\nRing tw', dropoffSellerNotes: 'Ring twice' })
      expect(sellerNoteAfterEdit(shortened, 'Floor: 3\nRing tw')).toBeUndefined()
    })
  })

  describe('point 8: a note shortened behind the line still counts as the same note', () => {
    it('admin "Floor: 3\\nRing tw", rider "Ring twice", sent "Floor: 3\\nRing thrice" writes "Ring thrice"', () => {
      const shortened = order({ dropoffNotes: 'Floor: 3\nRing tw', dropoffSellerNotes: 'Ring twice' })
      expect(sellerNoteAfterEdit(shortened, 'Floor: 3\nRing thrice')).toBe('Ring thrice')
    })
  })

  describe('point 9: an order with no floor or doorbell keeps the whole text', () => {
    it('sent "Floor: 2\\nRing" on an order with neither is written whole', () => {
      const plain = order({
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: 'Ring',
        dropoffSellerNotes: 'Ring',
      })
      expect(noteBehindFloorLine('Floor: 2\nRing', plain)).toEqual({ note: 'Floor: 2\nRing', hadLine: false })
      expect(sellerNoteAfterEdit(plain, 'Floor: 2\nRing')).toBe('Floor: 2\nRing')
    })

    it('blank floor and doorbell (spaces only) count as none', () => {
      expect(noteBehindFloorLine('Floor: 2\nRing', { dropoffFloor: '  ', dropoffDoorbell: '' })).toEqual({
        note: 'Floor: 2\nRing',
        hadLine: false,
      })
    })
  })

  describe('point 10: empty notes before the edit', () => {
    it('both notes null: a sent note is written to the rider copy', () => {
      const empty = order({ dropoffFloor: null, dropoffNotes: null, dropoffSellerNotes: null })
      expect(sellerNoteAfterEdit(empty, 'Ring once')).toBe('Ring once')
    })

    it("both notes empty strings (request-web stores ''): a sent note is written", () => {
      const empty = order({ dropoffFloor: null, dropoffNotes: '', dropoffSellerNotes: '' })
      expect(sellerNoteAfterEdit(empty, 'Ring once')).toBe('Ring once')
    })

    it('only the floor line before, rider copy empty: the first note typed reaches the rider', () => {
      const lineOnly = order({ dropoffNotes: 'Floor: 3', dropoffSellerNotes: '' })
      expect(sellerNoteAfterEdit(lineOnly, 'Floor: 3\nRing once')).toBe('Ring once')
    })

    it("a sent '' on an order with no floor writes ''", () => {
      const noFloor = order({ dropoffFloor: null, dropoffNotes: 'Ring', dropoffSellerNotes: 'Ring' })
      expect(sellerNoteAfterEdit(noFloor, '')).toBe('')
    })
  })
})
