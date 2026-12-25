import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { ShiftDateChangeAdminInput, ShiftDateUndoAdminQuery } from './shift-date.admin.input'

// Spec 0111 (AC-10, AC-11): validation of one-date shift change inputs through the exact global ValidationPipe
// from src/main.ts (implicit conversion on), so "", true, false and numeric strings are caught by the decorators.
describe('Shift date admin inputs (spec 0111, AC-10, AC-11)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: {
      enableImplicitConversion: true,
    },
  })

  const changeBody = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: ShiftDateChangeAdminInput })
  const undoQuery = (query: Record<string, unknown>) =>
    pipe.transform(query, { type: 'query', metatype: ShiftDateUndoAdminQuery })

  async function refusal(promise: Promise<unknown>): Promise<string> {
    try {
      await promise
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException)
      const response = (error as BadRequestException).getResponse() as { message: string | string[] }
      return Array.isArray(response.message) ? response.message.join(' | ') : String(response.message)
    }
    throw new Error('expected the input to be refused, but it passed')
  }

  const valid = {
    closed: false,
    riderCap: 4,
    note: 'Holiday cover',
    seen: '2026-12-20T10:00:00.000Z',
  }

  const CAP_SENTENCE = 'The rider cap must be a whole number from 1 to 50.'

  describe('ShiftDateChangeAdminInput', () => {
    it('passes a valid open change and a valid closed change with nulls', async () => {
      const open = (await changeBody(valid)) as ShiftDateChangeAdminInput
      expect(open).toBeInstanceOf(ShiftDateChangeAdminInput)
      expect(open).toEqual(valid)

      const closed = (await changeBody({
        closed: true,
        riderCap: null,
        note: null,
        seen: null,
      })) as ShiftDateChangeAdminInput
      expect(closed).toEqual({ closed: true, riderCap: null, note: null, seen: null })
    })

    // AC-10: rider limits 1 and 50 are accepted; 0 and 51 are refused.
    it('accepts riderCap bounds 1 and 50', async () => {
      expect(((await changeBody({ ...valid, riderCap: 1 })) as ShiftDateChangeAdminInput).riderCap).toBe(1)
      expect(((await changeBody({ ...valid, riderCap: 50 })) as ShiftDateChangeAdminInput).riderCap).toBe(50)
    })

    it.each([
      ['riderCap 0', 0, CAP_SENTENCE],
      ['riderCap 51', 51, CAP_SENTENCE],
      ['negative riderCap', -1, CAP_SENTENCE],
      ['fractional riderCap', 2.5, CAP_SENTENCE],
      ['riderCap as text ("5")', '5', 'riderCap must be sent as a number'],
      ['riderCap as empty string ("")', '', 'riderCap cannot be empty'],
      ['riderCap as true', true, 'riderCap must be sent as a number'],
      ['riderCap as false', false, 'riderCap must be sent as a number'],
    ])('refuses %s', async (_label, riderCap, sentence) => {
      expect(await refusal(changeBody({ ...valid, riderCap }))).toContain(sentence)
    })

    it.each([
      ['closed as "true"', 'true'],
      ['closed as "false"', 'false'],
      ['closed as 1', 1],
      ['closed as 0', 0],
      ['closed as null', null],
    ])('refuses %s instead of converting to boolean', async (_label, closed) => {
      await expect(changeBody({ ...valid, closed })).rejects.toBeInstanceOf(BadRequestException)
    })

    it.each([
      ['note as number', 123],
      ['note as boolean', true],
    ])('refuses %s instead of converting to text', async (_label, note) => {
      await expect(changeBody({ ...valid, note })).rejects.toBeInstanceOf(BadRequestException)
    })

    it.each([
      ['seen as non-ISO text', 'not-a-date'],
      ['seen as number', 123456],
      ['seen as boolean', false],
    ])('refuses %s', async (_label, seen) => {
      await expect(changeBody({ ...valid, seen })).rejects.toBeInstanceOf(BadRequestException)
    })

    it.each(['closed', 'riderCap', 'note', 'seen'])('refuses the body when %s is omitted', async (field) => {
      const body: Record<string, unknown> = { ...valid }
      delete body[field]
      await expect(changeBody(body)).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('ShiftDateUndoAdminQuery', () => {
    it('passes a strict ISO-8601 seen timestamp', async () => {
      const result = (await undoQuery({ seen: '2026-12-20T10:00:00.000Z' })) as ShiftDateUndoAdminQuery
      expect(result).toBeInstanceOf(ShiftDateUndoAdminQuery)
      expect(result.seen).toBe('2026-12-20T10:00:00.000Z')
    })

    it.each([
      ['omitted seen', {}],
      ['empty seen', { seen: '' }],
      ['non-ISO seen', { seen: 'yesterday' }],
    ])('refuses %s', async (_label, query) => {
      await expect(undoQuery(query)).rejects.toBeInstanceOf(BadRequestException)
    })
  })
})
