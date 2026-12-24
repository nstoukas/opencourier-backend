import { Injectable } from '@nestjs/common'
import { EnumDashboardLoginChangeKind, EnumUserRole, Prisma } from '@prisma/types'
import { ADMIN_LABEL_SELECT } from 'src/domains/user/admin-label'
import { DASHBOARD_ROLES, DashboardRole, isAlsoRiderOrRestaurant } from 'src/domains/user/dashboard-login'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// What a dashboard login's row carries: never its password. `satisfies` checks the object without widening its type.
const LOGIN_SELECT = { ...ADMIN_LABEL_SELECT, role: true, closedAt: true } satisfies Prisma.UserSelect
export type DashboardLoginRow = Prisma.UserGetPayload<{ select: typeof LOGIN_SELECT }>

const CHANGE_INCLUDE = { actor: { select: ADMIN_LABEL_SELECT } } satisfies Prisma.DashboardLoginChangeInclude
export type DashboardLoginChangeRow = Prisma.DashboardLoginChangeGetPayload<{ include: typeof CHANGE_INCLUDE }>

// Why a change was refused; nothing was written then.
export type DashboardLoginRefusal =
  | 'ACTOR_NOT_ADMIN' // the person acting was closed or lost the role a moment ago
  | 'MISSING'
  | 'OWN'
  | 'MIXED'
  | 'CLOSED'
  | 'OPEN'
  | 'SAME_ROLE'

// Each kind of change with what it needs. TypeScript knows, from `kind`, which other fields are there.
export type DashboardLoginEdit =
  | { kind: 'CLOSED' }
  | { kind: 'REOPENED'; passwordHash: string }
  | { kind: 'ROLE_CHANGED'; role: DashboardRole }
  | { kind: 'PASSWORD_SET'; passwordHash: string }

// Spec 0108: the dashboard's logins (admins and dispatchers) and the record of what happened to each. Every write and its
// line in the record are one transaction, so neither is ever there without the other.
@Injectable()
export class DashboardLoginRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async findAll(): Promise<DashboardLoginRow[]> {
    return this.prisma.user.findMany({ where: { role: { hasSome: DASHBOARD_ROLES } }, select: LOGIN_SELECT })
  }

  async exists(userId: string): Promise<boolean> {
    return (await this.find(userId, this.prisma)) !== null
  }

  // Newest first; two in the same millisecond by id, so the order never changes between two reads.
  async findChanges(userId: string): Promise<DashboardLoginChangeRow[]> {
    return this.prisma.dashboardLoginChange.findMany({
      where: { userId },
      include: CHANGE_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
  }

  async create(
    actorUserId: string,
    login: { email: string; displayName: string; passwordHash: string; role: DashboardRole },
    now: Date
  ): Promise<DashboardLoginRow | 'ACTOR_NOT_ADMIN'> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await this.lockOpenAdmins(tx)).includes(actorUserId)) return 'ACTOR_NOT_ADMIN'
      const { passwordHash, role, ...rest } = login
      const created = await tx.user.create({
        data: { ...rest, password: passwordHash, role: [role] },
        select: LOGIN_SELECT,
      })
      await tx.dashboardLoginChange.create({
        data: {
          userId: created.id,
          actorUserId,
          kind: EnumDashboardLoginChangeKind.CREATED,
          newRole: role,
          createdAt: now,
        },
      })
      return created
    })
  }

  // An admin's change to someone else's login. `clock` is Node's (never the database's): tokens are dated by the same one.
  // It is a function because the time must be read after the wait for the locks: a session opened with the old password
  // during that wait would otherwise be dated later than the change, and stay open.
  async change(
    actorUserId: string,
    userId: string,
    edit: DashboardLoginEdit,
    clock: () => Date
  ): Promise<DashboardLoginRow | DashboardLoginRefusal> {
    return this.prisma.$transaction(async (tx) => {
      // AC-17: two admins closing each other wait here for one another. The second then finds itself closed, and stops, so
      // at least one open admin always remains.
      if (!(await this.lockOpenAdmins(tx)).includes(actorUserId)) return 'ACTOR_NOT_ADMIN'
      const login = await this.find(userId, tx)
      if (!login) return 'MISSING'
      if (login.id === actorUserId) return 'OWN'
      if (isAlsoRiderOrRestaurant(login)) return 'MIXED'
      const closed = login.closedAt !== null
      if (edit.kind === 'REOPENED' ? !closed : closed) return closed ? 'CLOSED' : 'OPEN'

      // Not mixed, so the login holds exactly one role.
      const oldRole = login.role[0]
      if (edit.kind === 'ROLE_CHANGED' && edit.role === oldRole) return 'SAME_ROLE'

      const now = clock()
      const updated = await tx.user.update({
        where: { id: userId },
        // Every change also dates the credentials: tokens issued before it stop working. On reopening too, so an old token
        // does not come back to life with the login (AC-15).
        data: { ...columnsOf(edit, now), credentialsChangedAt: now },
        select: LOGIN_SELECT,
      })
      const roles = edit.kind === 'ROLE_CHANGED' ? { oldRole, newRole: edit.role } : {}
      await tx.dashboardLoginChange.create({
        data: { userId, actorUserId, kind: edit.kind, ...roles, createdAt: now },
      })
      return updated
    })
  }

  // AC-18: a person's own new password. `oldHash` in the condition: a password an admin set, or a close, that landed since
  // the current password was checked is never overwritten. False then, with nothing written.
  async setOwnPassword(userId: string, oldHash: string, newHash: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: userId, password: oldHash, closedAt: null, role: { hasSome: DASHBOARD_ROLES } },
        data: { password: newHash, credentialsChangedAt: now },
      })
      if (count === 0) return false
      await tx.dashboardLoginChange.create({
        data: { userId, actorUserId: userId, kind: EnumDashboardLoginChangeKind.PASSWORD_SET, createdAt: now },
      })
      return true
    })
  }

  private async find(userId: string, db: Prisma.TransactionClient): Promise<DashboardLoginRow | null> {
    return db.user.findFirst({ where: { id: userId, role: { hasSome: DASHBOARD_ROLES } }, select: LOGIN_SELECT })
  }

  // The ids of every open admin, their rows locked until the transaction ends. Always in id order, so two transactions
  // can't each hold what the other waits for. After a wait Postgres reads the row again, so an admin closed meanwhile is
  // not in the answer. NO KEY: a new delivery event that names one of them is still saved meanwhile.
  private async lockOpenAdmins(tx: Prisma.TransactionClient): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "User"
      WHERE 'ADMIN' = ANY ("role") AND "closedAt" IS NULL
      ORDER BY "id"
      FOR NO KEY UPDATE`
    return rows.map((row) => row.id)
  }
}

// What each kind of change writes on the login itself.
function columnsOf(edit: DashboardLoginEdit, now: Date): Prisma.UserUpdateInput {
  switch (edit.kind) {
    case 'CLOSED':
      return { closedAt: now }
    case 'REOPENED':
      return { closedAt: null, password: edit.passwordHash }
    case 'ROLE_CHANGED':
      return { role: [edit.role as EnumUserRole] }
    case 'PASSWORD_SET':
      return { password: edit.passwordHash }
  }
}
