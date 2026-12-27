import { Injectable } from '@nestjs/common'
import { CourierLogin, EnumDevicePlatform, Prisma } from '@prisma/types'
import { ACTIVE_SOS_WHERE } from 'src/domains/sos/sos-incident-state'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { lockRider, WAIT_FOR_RIDER_ERASE } from './courier-account.repository'

export interface NewCourierLogin {
  courierId: string
  // The stored password hash this sign in was proven with. A login is opened only while it is still the stored one.
  provenPassword: string
  platform: EnumDevicePlatform | null
  phoneModel: string | null
  now: Date
  expiresAt: Date
}

export type SignOutOthersOutcome =
  | { outcome: 'DONE'; signedOut: number }
  | { outcome: 'SIGNED_OUT' }
  | { outcome: 'IN_SOS' }

// The phones signed in to a rider's account (spec 0117): one row per sign in, and its tokens work only while it exists.
//
// Adding a row, and deleting one by a person's act, first locks the rider's row. So a sign in, a sign out and a new password
// at the same moment wait for each other. A renewal and the nightly clean up touch only the login's own row.
@Injectable()
export class CourierLoginRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // Asked on every rider request. With the user's id too, so a login works for its own rider only.
  async exists(loginId: string, userId: string): Promise<boolean> {
    const login = await this.prisma.courierLogin.findUnique({
      where: { id: loginId },
      select: { courier: { select: { userId: true } } },
    })
    return login?.courier.userId === userId
  }

  // AC-13: null when the rider was deactivated, or the password changed after it was proven. Then nothing is written.
  async open(login: NewCourierLogin): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      await lockRider(login.courierId, tx)
      const rider = await tx.courier.findUnique({
        where: { id: login.courierId },
        select: { deactivatedAt: true, user: { select: { password: true } } },
      })
      if (!rider || rider.deactivatedAt || rider.user.password !== login.provenPassword) return null
      const { id } = await tx.courierLogin.create({
        data: {
          courierId: login.courierId,
          platform: login.platform,
          phoneModel: login.phoneModel,
          createdAt: login.now,
          expiresAt: login.expiresAt,
        },
        select: { id: true },
      })
      return id
    }, WAIT_FOR_RIDER_ERASE)
  }

  // AC-4: a renewal keeps the row and its sign in time. One conditional write, so a sign out at the same moment either
  // comes first (nothing matches, false) or deletes the renewed row.
  async renew(loginId: string, userId: string, now: Date, expiresAt: Date): Promise<boolean> {
    const { count } = await this.prisma.courierLogin.updateMany({
      where: { id: loginId, courier: { userId }, expiresAt: { gt: now } },
      data: { expiresAt },
    })
    return count > 0
  }

  // AC-2: the asking phone first, then the others, newest first, at most `limit` together, and how many there are in all.
  // A login past its end is signed out already and only waits for the nightly clean up, so it is not listed.
  async list(
    courierId: string,
    thisLoginId: string,
    now: Date,
    limit: number
  ): Promise<{ total: number; logins: CourierLogin[] }> {
    const others: Prisma.CourierLoginWhereInput = { courierId, id: { not: thisLoginId }, expiresAt: { gt: now } }
    const [mine, rest, otherCount] = await Promise.all([
      this.prisma.courierLogin.findMany({ where: { id: thisLoginId, courierId } }),
      this.prisma.courierLogin.findMany({
        where: others,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit - 1,
      }),
      this.prisma.courierLogin.count({ where: others }),
    ])
    return { total: mine.length + otherCount, logins: [...mine, ...rest] }
  }

  // AC-6, AC-8, AC-19: deletes every login of the rider but this one. Of two phones asking at once, the second finds its own
  // row gone and answers SIGNED_OUT, so exactly one stays. The offer alert addresses go with their logins (cascade).
  async signOutOthers(courierId: string, thisLoginId: string): Promise<SignOutOthersOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await lockRider(courierId, tx)
      if (!(await tx.courierLogin.findFirst({ where: { id: thisLoginId, courierId }, select: { id: true } }))) {
        return { outcome: 'SIGNED_OUT' }
      }
      // Opening an SOS takes the same lock, so none can start between this check and the delete.
      const sos = await tx.sosIncident.findFirst({ where: { courierId, ...ACTIVE_SOS_WHERE }, select: { id: true } })
      if (sos) return { outcome: 'IN_SOS' }
      const { count } = await tx.courierLogin.deleteMany({ where: { courierId, id: { not: thisLoginId } } })
      return { outcome: 'DONE', signedOut: count }
    }, WAIT_FOR_RIDER_ERASE)
  }

  // AC-11: this phone logs out.
  async close(courierId: string, loginId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockRider(courierId, tx)
      await tx.courierLogin.deleteMany({ where: { id: loginId, courierId } })
    }, WAIT_FOR_RIDER_ERASE)
  }
}
