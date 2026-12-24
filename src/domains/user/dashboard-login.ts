import { EnumUserRole } from '@prisma/types'

// Spec 0108: a dashboard login is an admin's or a dispatcher's. A dispatcher runs the shift; settings, accounts, bills and
// privacy work stay with admins.
export const DASHBOARD_ROLES: EnumUserRole[] = [EnumUserRole.ADMIN, EnumUserRole.DISPATCHER]

// The roles an admin can give on the Logins page. A type, so no code can hand out a rider's or a restaurant's role there.
export type DashboardRole = 'ADMIN' | 'DISPATCHER'

export function hasDashboardRole(user: { role: EnumUserRole[] }): boolean {
  return user.role.some((role) => DASHBOARD_ROLES.includes(role))
}

// Whether to give the whole answer (an admin) or the dispatcher's. Anyone who is not surely an admin gets the smaller one.
export function isAdmin(user: { role: EnumUserRole[] }): boolean {
  return user.role.includes(EnumUserRole.ADMIN)
}

// The role a dashboard login shows. An admin's login may also be a rider's (AC-22); it still shows as an admin's.
export function dashboardRoleOf(user: { role: EnumUserRole[] }): DashboardRole {
  return isAdmin(user) ? EnumUserRole.ADMIN : EnumUserRole.DISPATCHER
}

// AC-22: a login that is also a rider's or a restaurant's is not changed from the Logins page.
export function isAlsoRiderOrRestaurant(user: { role: EnumUserRole[] }): boolean {
  return user.role.includes(EnumUserRole.COURIER) || user.role.includes(EnumUserRole.PARTNER)
}

// AC-14: what a closed login is told at every door.
export const LOGIN_CLOSED_MESSAGE = 'This login is closed. Ask an admin.'

// The refusals an admin reads on the Logins page. Their codes and Greek are in src/localization.
export const DASHBOARD_LOGIN_SENTENCES = {
  notFound: 'This login was not found.',
  own: "You can't change your own login here.",
  mixed: "This login is also a rider's or a restaurant's, so it can't be changed here.",
  closed: 'This login is closed. Reopen it first.',
  alreadyClosed: 'This login is already closed.',
  alreadyOpen: 'This login is already open.',
  sameRole: 'This login already has that role.',
  nameMissing: 'Write a name.',
}

// AC-5: a new email for a restaurant gives it a new login, which is an admin's to do.
export const RESTAURANT_EMAIL_ADMIN_ONLY_MESSAGE = 'Only an admin can give a restaurant a new login email.'
