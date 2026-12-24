// First: it sets up the settings the whole server reads, before anything imports them.
import { wholeServer } from 'src/persistence/whole-server.spec'
import { EnumSosOutcome, EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addRider, addSos, addUser, NOW } from 'src/persistence/test-rows.spec'

// Spec 0108 (AC-7): the rider's emergency contact is in one SOS that is not closed, opened, and nowhere else. The whole
// server on a real Postgres, so the read of the contact and every SOS answer are the real ones.
describe('the emergency contact of an SOS (spec 0108)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)
  const NAME = 'Maria Contact'
  const PHONE = '+306911111111'
  const base = `/${ADMIN_API_V1_PREFIX}/sos`

  const person = (role: EnumUserRole) => addUser(database.prisma, { role: [role], email: `${role.toLowerCase()}@coop.gr` })
  const rider = () => addRider(database.prisma, { emergencyContactName: NAME, emergencyContactPhone: PHONE })

  describe.each([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])('for a %s', (role) => {
    test.each([
      ['an active', {}],
      ['an awaiting close', { safeAt: NOW }],
    ])('opening %s incident carries the contact', async (_what, fields) => {
      const sos = await addSos(database.prisma, { courierId: (await rider()).id, ...fields })
      const client = await server.as(await person(role))

      const res = await client.get(`${base}/${sos.id}`)

      expect(res.status).toBe(200)
      expect(res.body.result).toMatchObject({ emergencyContactName: NAME, emergencyContactPhone: PHONE })
    })

    test('a closed incident leaves both keys out', async () => {
      const closer = await person(EnumUserRole.ADMIN)
      const sos = await addSos(database.prisma, {
        courierId: (await rider()).id,
        closedAt: NOW,
        closedByUserId: closer.id,
        outcome: EnumSosOutcome.FALSE_ALARM,
      })
      const client = await server.as(role === EnumUserRole.ADMIN ? closer : await person(role))

      const res = await client.get(`${base}/${sos.id}`)

      expect(res.status).toBe(200)
      // The server wraps an answer in `result`; the id shows this is the incident.
      expect(res.body.result.id).toBe(sos.id)
      expect(res.body.result).not.toHaveProperty('emergencyContactName')
      expect(res.body.result).not.toHaveProperty('emergencyContactPhone')
      expect(res.text).not.toContain(PHONE)
    })

    test('the lists and the answer to closing never carry it', async () => {
      const sos = await addSos(database.prisma, { courierId: (await rider()).id })
      const client = await server.as(await person(role))

      const current = await client.get(`${base}?status=current`)
      const close = await client.post(`${base}/${sos.id}/close`, { outcome: EnumSosOutcome.FALSE_ALARM })
      const closed = await client.get(`${base}?status=closed`)

      expect([current.status, close.status, closed.status]).toEqual([200, 200, 200])
      expect(current.body.result).toHaveLength(1)
      expect(closed.body.result.data).toHaveLength(1)
      for (const res of [current, close, closed]) {
        expect(res.text).not.toContain('emergencyContact')
        expect(res.text).not.toContain(NAME)
        expect(res.text).not.toContain(PHONE)
      }
    })
  })
})
