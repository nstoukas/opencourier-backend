import { AsyncLocalStorage } from 'async_hooks'
import { EnumEventActor } from '@prisma/types'

// Spec 0107: which admin the code running now works for, so every delivery event an admin's click writes can store
// them, however many calls deep it is written.
// AsyncLocalStorage (built into Node) keeps one value for a piece of work and everything that work awaits. Two
// requests at the same moment each see only their own value, which a plain variable could not promise.
const actingAdmin = new AsyncLocalStorage<string | null>()

// Runs `work` with this admin remembered. With null nobody is, even inside another admin's request: a rider's own wait
// that is paid late, during an admin's click, must not read as set off by that admin.
// `<T>` stands for whatever `work` returns, and this returns the same.
export function runAsAdmin<T>(adminUserId: string | null | undefined, work: () => T): T {
  return actingAdmin.run(adminUserId ?? null, work)
}

// The admin the code running now works for; null for a rider, a restaurant or the server's own clock.
function actingAdminId(): string | null {
  return actingAdmin.getStore() ?? null
}

// A delivery event's row with the acting admin added. Only on ADMIN and SYSTEM events: what a rider or a restaurant
// does is theirs, even when it happens inside an admin's request (a rider on auto accept). An id already on the row
// stays. Used on the row being saved only: pushes, sockets and webhooks read the event object, which never gets it.
export function withActingAdmin<Row extends { actor: EnumEventActor; adminUserId?: string | null }>(
  row: Row
): Row & { adminUserId?: string | null } {
  if (row.actor !== EnumEventActor.ADMIN && row.actor !== EnumEventActor.SYSTEM) return row
  const adminUserId = row.adminUserId ?? actingAdminId()
  return adminUserId ? { ...row, adminUserId } : row
}
