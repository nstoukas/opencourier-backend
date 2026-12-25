import { isPublicIp } from './public-ip'

// Row 412: which addresses a production webhook may reach. Each inner range is checked at its two ends, and the
// addresses just outside it stay public.
describe('isPublicIp (row 412)', () => {
  test.each([
    ['this machine', '0.0.0.0', '0.255.255.255'],
    ['private 10/8', '10.0.0.0', '10.255.255.255'],
    ['carrier inner network', '100.64.0.0', '100.127.255.255'],
    ['loopback', '127.0.0.0', '127.255.255.255'],
    ['link local', '169.254.0.0', '169.254.255.255'],
    ['private 172.16/12', '172.16.0.0', '172.31.255.255'],
    ['reserved 192.0.0/24', '192.0.0.0', '192.0.0.255'],
    ['documentation 192.0.2/24', '192.0.2.0', '192.0.2.255'],
    ['old 6to4 relays', '192.88.99.0', '192.88.99.255'],
    ['private 192.168/16', '192.168.0.0', '192.168.255.255'],
    ['network tests', '198.18.0.0', '198.19.255.255'],
    ['documentation 198.51.100/24', '198.51.100.0', '198.51.100.255'],
    ['documentation 203.0.113/24', '203.0.113.0', '203.0.113.255'],
    ['multicast and reserved', '224.0.0.0', '255.255.255.255'],
  ])('%s is not public (%s to %s)', (_name, first, last) => {
    expect([isPublicIp(first), isPublicIp(last)]).toEqual([false, false])
  })

  test.each([
    '1.0.0.0',
    '8.8.8.8',
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.167.255.255',
    '192.169.0.0',
    '198.17.255.255',
    '198.20.0.0',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '2a00:1450:4001:82a::200e',
  ])('%s is public', (ip) => {
    expect(isPublicIp(ip)).toBe(true)
  })

  test("the cloud's metadata address is not public", () => {
    expect(isPublicIp('169.254.169.254')).toBe(false)
  })

  test.each([
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::127.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '2001::1',
    '2001:db8::1',
    '3fff::1',
    '64:ff9b:1::1',
  ])('IPv6 %s is not public', (ip) => {
    expect(isPublicIp(ip)).toBe(false)
  })

  // Mapped, NAT64 and 6to4 addresses end at the IPv4 address inside them.
  test.each([
    ['::ffff:10.0.0.1', false],
    ['::ffff:127.0.0.1', false],
    ['::ffff:7f00:1', false],
    ['::ffff:169.254.169.254', false],
    ['64:ff9b::a00:1', false],
    ['64:ff9b::7f00:1', false],
    ['2002:a00:1::1', false],
    ['2002:7f00:1::', false],
    ['2002:c0a8:101::1', false],
    ['::ffff:8.8.8.8', true],
    ['64:ff9b::808:808', true],
    ['2002:808:808::1', true],
  ])('%s is judged by the IPv4 address inside: public %s', (ip, expected) => {
    expect(isPublicIp(ip)).toBe(expected)
  })

  test.each(['', 'localhost', 'example.com', '127.1', '[::1]', '8.8.8.8 ', '256.1.1.1'])(
    'text that is not an IP address (%j) is not public',
    (text) => {
      expect(isPublicIp(text)).toBe(false)
    }
  )
})
