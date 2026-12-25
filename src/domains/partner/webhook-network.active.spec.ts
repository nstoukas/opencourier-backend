import { leadsInside, NOT_PUBLIC_ERROR_CODE, PUBLIC_ONLY_REQUEST, refuseInnerIp } from './webhook-network'

// Row 412: the name checks at save and at connect time. DNS is stubbed, so no test asks the network anything.
// `require` gives the real `dns` module object, whose two lookups can be replaced for one test.
const dns = require('dns') as typeof import('dns')

type Answer = { address: string; family: number }
const PUBLIC_V4: Answer = { address: '93.184.216.34', family: 4 }
const PUBLIC_V6: Answer = { address: '2606:4700:4700::1111', family: 6 }
const INNER_V4: Answer = { address: '10.0.0.7', family: 4 }
const INNER_V6: Answer = { address: '::1', family: 6 }
const NOT_FOUND = () => Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })

afterEach(() => jest.restoreAllMocks())

describe('leadsInside, asked when an address is saved (row 412)', () => {
  const resolvesTo = (...found: Answer[]) =>
    jest.spyOn(dns.promises, 'lookup').mockImplementation((async () => found) as never)

  test.each([
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'https://2130706433/hook',
    'https://0x7f.1/hook',
    'https://192.168.1.10:8443/hook',
    'https://[::ffff:10.0.0.1]/hook',
  ])('%s is an inner IP: true, with no DNS question', async (address) => {
    const lookup = resolvesTo(PUBLIC_V4)
    await expect(leadsInside(address)).resolves.toBe(true)
    expect(lookup).not.toHaveBeenCalled()
  })

  test.each(['https://93.184.216.34/hook', 'https://[2606:4700:4700::1111]/hook'])(
    '%s is a public IP: false',
    async (address) => {
      await expect(leadsInside(address)).resolves.toBe(false)
    }
  )

  test.each([
    ['one inner address', [INNER_V4], true],
    ['a public then an inner address', [PUBLIC_V4, INNER_V4], true],
    ['an inner then a public address', [INNER_V6, PUBLIC_V4], true],
    ['only public addresses', [PUBLIC_V4, PUBLIC_V6], false],
  ])('a name with %s: %#', async (_how, found, inside) => {
    const lookup = resolvesTo(...found)
    await expect(leadsInside('https://hooks.example.test/x')).resolves.toBe(inside)
    expect(lookup).toHaveBeenCalledWith('hooks.example.test', { all: true })
  })

  test('a name that does not resolve now is let through', async () => {
    jest.spyOn(dns.promises, 'lookup').mockImplementation((async () => Promise.reject(NOT_FOUND())) as never)
    await expect(leadsInside('https://not-up-yet.example.test/x')).resolves.toBe(false)
  })
})

describe('refuseInnerIp, for an address written as an IP (row 412)', () => {
  test.each(['https://127.0.0.1/x', 'https://[::1]/x', 'https://[fd00::2]/x', 'http://169.254.169.254/latest'])(
    '%s throws, with a code and no address in the message',
    (address) => {
      let thrown: NodeJS.ErrnoException | undefined
      try {
        refuseInnerIp(address)
      } catch (error) {
        thrown = error as NodeJS.ErrnoException
      }
      expect(thrown?.code).toBe(NOT_PUBLIC_ERROR_CODE)
      expect(thrown?.message).not.toMatch(/127|::|169|latest/)
    }
  )

  test.each(['https://93.184.216.34/x', 'https://[2606:4700:4700::1111]/x', 'https://own.example/x'])(
    '%s passes',
    (address) => {
      expect(() => refuseInnerIp(address)).not.toThrow()
    }
  )
})

// Node calls an agent's `lookup` when it connects, in one of two forms: all the addresses, or one and its family.
describe("the lookup of the webhooks' own agents (row 412)", () => {
  const agents = [
    ['http', PUBLIC_ONLY_REQUEST.httpAgent],
    ['https', PUBLIC_ONLY_REQUEST.httpsAgent],
  ] as const

  const answers = (error: Error | null, found: Answer[]) =>
    jest
      .spyOn(dns, 'lookup')
      .mockImplementation(((_host: string, _options: unknown, done: (...a: unknown[]) => void) =>
        done(error, found)) as never)

  const ask = (agent: (typeof agents)[number][1], all: boolean) =>
    new Promise<unknown[]>((resolve) => {
      const lookup = (agent as unknown as { options: { lookup: Function } }).options.lookup
      lookup('hooks.example.test', { all }, (...given: unknown[]) => resolve(given))
    })

  describe.each(agents)('%s', (_name, agent) => {
    test('a new connection each time, never a kept one', () => {
      expect((agent as unknown as { keepAlive: boolean }).keepAlive).toBe(false)
    })

    test('all: true, public addresses: all of them are passed on', async () => {
      answers(null, [PUBLIC_V4, PUBLIC_V6])
      expect(await ask(agent, true)).toEqual([null, [PUBLIC_V4, PUBLIC_V6]])
    })

    test('all: false, public addresses: the first one and its family', async () => {
      answers(null, [PUBLIC_V6, PUBLIC_V4])
      expect(await ask(agent, false)).toEqual([null, PUBLIC_V6.address, 6])
    })

    test.each([true, false])('all: %s, one inner address among public ones: refused, no address given', async (all) => {
      for (const found of [[INNER_V4], [PUBLIC_V4, INNER_V4], [INNER_V6, PUBLIC_V4]]) {
        answers(null, found)
        const [error, ...given] = await ask(agent, all)
        expect((error as NodeJS.ErrnoException | null)?.code).toBe(NOT_PUBLIC_ERROR_CODE)
        expect(JSON.stringify(given)).not.toMatch(/10\.0\.0\.7|::1|93\.184/)
      }
    })

    test.each([true, false])('all: %s, a name that does not resolve: the DNS error is passed on', async (all) => {
      answers(NOT_FOUND(), [])
      const [error] = await ask(agent, all)
      expect((error as NodeJS.ErrnoException).code).toBe('ENOTFOUND')
    })
  })
})
