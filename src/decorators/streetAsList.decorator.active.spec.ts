import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { IsOptional } from 'class-validator'
import { StreetAsList } from './streetAsList.decorator'

// Minimal DTO to verify StreetAsList with the exact global ValidationPipe options from src/main.ts.
class TestAddressDto {
  @StreetAsList()
  @IsOptional()
  streetAddress?: string[]
}

describe('StreetAsList decorator (Row 332)', () => {
  // Exact global ValidationPipe options from src/main.ts (enableImplicitConversion: true).
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: {
      enableImplicitConversion: true,
    },
  })

  const transform = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: TestAddressDto }) as Promise<TestAddressDto>

  it('stores a plain text street whole as a single-element list, never taking only the first letter', async () => {
    const res = await transform({ streetAddress: 'Κοραή 5' })
    expect(res.streetAddress).toEqual(['Κοραή 5'])
  })

  it('trims leading and trailing spaces from a plain text street', async () => {
    const res = await transform({ streetAddress: '  Κοραή 5  ' })
    expect(res.streetAddress).toEqual(['Κοραή 5'])
  })

  it('keeps a single-entry list of text whole', async () => {
    const res = await transform({ streetAddress: ['Κοραή 5'] })
    expect(res.streetAddress).toEqual(['Κοραή 5'])
  })

  it('joins multiple text lines with ", " and skips blank lines', async () => {
    const twoLines = await transform({ streetAddress: ['Κοραή 5', '2ος όροφος'] })
    expect(twoLines.streetAddress).toEqual(['Κοραή 5, 2ος όροφος'])

    const withBlanks = await transform({ streetAddress: ['  Κοραή 5 ', '   ', '', 'Βόλος  '] })
    expect(withBlanks.streetAddress).toEqual(['Κοραή 5, Βόλος'])
  })

  it('leaves an omitted street undefined so LocationDomainService stores null', async () => {
    const res = await transform({})
    expect(res.streetAddress).toBeUndefined()
  })

  it.each([
    ['null', { streetAddress: null }],
    ['empty string', { streetAddress: '' }],
    ['only spaces', { streetAddress: '   ' }],
    ['empty list', { streetAddress: [] }],
    ['list of empty and space-only strings', { streetAddress: ['', '   ', '\t'] }],
  ])('normalizes %s to an empty list (no street)', async (_label, body) => {
    const res = await transform(body)
    expect(res.streetAddress).toEqual([])
  })

  it.each([
    ['a number', 123],
    ['zero', 0],
    ['boolean true', true],
    ['boolean false', false],
    ['an object', { street: 'Κοραή 5' }],
    ['an empty object', {}],
    ['a list containing a number', ['Κοραή 5', 5]],
    ['a list containing boolean true', [true]],
    ['a list containing null', ['Κοραή 5', null]],
    ['a list containing an object', [{ street: 'Κοραή 5' }]],
    ['a nested list', [['Κοραή 5']]],
  ])('refuses %s with 400 BadRequestException and one plain sentence', async (_label, badValue) => {
    try {
      await transform({ streetAddress: badValue })
      throw new Error('expected BadRequestException')
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException)
      const response = (error as BadRequestException).getResponse() as { message?: string | string[] }
      expect(response.message).toBe('streetAddress must be sent as text, or as a list of texts')
    }
  })
})
