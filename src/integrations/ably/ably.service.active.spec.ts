import { EnumUserRole } from '@prisma/types'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { AblyService } from './ably.service'

// Spec 0108 (AC-11): what a token lets each dashboard login listen to.
describe('The Ably token of a dashboard login (Spec 0108)', () => {
  const createTokenRequest = jest.fn(async (request: object) => request)
  const service = new AblyService()
  Object.assign(service, { ablyRealtime: { auth: { createTokenRequest } } })

  test.each([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])(
    'a %s listens to the admin channels and nothing else',
    async (role) => {
      const token = await service.createToken({ id: 'u1', role: [role] } as UserEntity)
      expect(token).toEqual({ capability: { 'ADMIN.*': ['subscribe'] } })
    }
  )
})
