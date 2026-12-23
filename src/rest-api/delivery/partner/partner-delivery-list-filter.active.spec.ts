import { BadRequestException } from '@nestjs/common'
import { PARTNER_DELIVERY_SEARCH_MAX, readPartnerListFilter } from './partner-delivery-list-filter'

// Spec 0097 (AC-1, AC-3, AC-7): the two arguments as read from the address, before anything parses them.

const URL_PATH = '/api/partner/v1/deliveries'
const read = (query: string) => readPartnerListFilter(`${URL_PATH}?${query}`)

describe('readPartnerListFilter (spec 0097)', () => {
  it.each([
    ['no query at all', URL_PATH],
    ['an empty string', ''],
    ['only paging', `${URL_PATH}?page=2&perPage=5`],
    ['an empty search', `${URL_PATH}?search=`],
    ['a search of spaces', `${URL_PATH}?search=%20%20+`],
  ])('is undefined for %s', (_label, url) => {
    expect(readPartnerListFilter(url)).toBeUndefined()
  })

  it.each(['open', 'ended'])('takes state=%s alone, with no search key', (state) => {
    expect(read(`state=${state}`)).toStrictEqual({ state })
  })

  it('takes a search alone, with no state key, and both together', () => {
    expect(read('search=maria')).toStrictEqual({ search: 'maria' })
    expect(read('state=ended&search=maria&page=2')).toStrictEqual({ state: 'ended', search: 'maria' })
    expect(read('state=open&search=%20')).toStrictEqual({ state: 'open' })
  })

  it.each(['done', 'OPEN', 'null', 'true', '1', '', '%20open'])('refuses state=%s', (state) => {
    expect(() => read(`state=${state}`)).toThrow(BadRequestException)
  })

  it('takes the first of a repeated argument', () => {
    expect(read('state=ended&state=open&search=a1&search=b2')).toStrictEqual({ state: 'ended', search: 'a1' })
    expect(read('state=open&state=nonsense')).toStrictEqual({ state: 'open' })
    expect(() => read('state=nonsense&state=open')).toThrow(BadRequestException)
    expect(read('search=&search=maria')).toBeUndefined()
  })

  it.each(['1e5', '12.50', '007', 'null', 'true', '{"a":1}'])('keeps search=%s as the text typed', (text) => {
    expect(read(`search=${encodeURIComponent(text)}`)).toStrictEqual({ search: text })
  })

  it('undoes %20, + and Greek in the address, and trims', () => {
    expect(read('search=%20Maria%20Papa%20')).toStrictEqual({ search: 'Maria Papa' })
    expect(read('search=+Maria+Papa+')).toStrictEqual({ search: 'Maria Papa' })
    expect(read('search=A%2B1')).toStrictEqual({ search: 'A+1' })
    expect(read('search=%CE%9D%CE%AF%CE%BA%CE%BF%CF%82')).toStrictEqual({ search: 'Νίκος' })
    expect(read('search=%23abc%26d')).toStrictEqual({ search: '#abc&d' })
  })

  it('keeps a second "?" that was typed (only the first one starts the query)', () => {
    expect(read('search=a?b')).toStrictEqual({ search: 'a?b' })
    expect(read('search=??&state=open')).toStrictEqual({ state: 'open', search: '??' })
  })

  it.each(['%00', 'ab%00cd', 'maria%00'])('refuses a NUL character (search=%s)', (query) => {
    expect(() => read(`search=${query}`)).toThrow(BadRequestException)
  })

  it('accepts 100 characters and refuses 101', () => {
    const longest = 'α'.repeat(PARTNER_DELIVERY_SEARCH_MAX)
    expect(PARTNER_DELIVERY_SEARCH_MAX).toBe(100)
    expect(read(`search=${encodeURIComponent(longest)}`)).toStrictEqual({ search: longest })
    expect(() => read(`search=${encodeURIComponent(longest + 'α')}`)).toThrow(BadRequestException)
  })

  it('counts the length after trimming', () => {
    const longest = 'a'.repeat(100)
    expect(read(`search=%20%20${longest}%20%20`)).toStrictEqual({ search: longest })
  })
})
