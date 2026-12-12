import { EnumCourierStatus, Prisma } from '@prisma/types'
import { escapeLikeText, searchDigits, searchWords } from 'src/rest-api/common/search-fold'

// The admin couriers list's tabs and search (row 97). The route took only the page before, so the
// board's tabs and search box had nothing to ask.
// Spec 0051 (AC-6, cross check 14): 'deactivated' lists the riders whose account is deactivated; the
// other tabs still show them, with a label, except Working now (a deactivated rider is never working).
export const ADMIN_COURIER_STATUSES = ['all', 'working', 'offline', 'deactivated'] as const
// `(typeof X)[number]` = one of the array's values: 'all' | 'working' | 'offline' | 'deactivated'.
export type AdminCourierStatus = (typeof ADMIN_COURIER_STATUSES)[number]

// "Working now" is Online or Last call: a rider on last call takes no new offers but is still
// finishing deliveries, so they are working (decision 97.1).
const WORKING = [EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL]

// The longest search text the list accepts; longer is refused with a 400.
export const MAX_COURIER_SEARCH_LENGTH = 100

// `crossScriptIds` (row 261): for a search word, the riders whose name matches it in the other script,
// from `CourierDomainService.crossScriptMatches`. Optional, so a caller without it searches as before.
export function adminCourierListWhere(filter: {
  status?: AdminCourierStatus
  search?: string
  crossScriptIds?: Map<string, string[]>
}): Prisma.CourierWhereInput {
  const where: Prisma.CourierWhereInput = {}

  switch (filter.status) {
    case 'working':
      where.status = { in: WORKING }
      break
    case 'offline':
      where.status = EnumCourierStatus.OFFLINE
      break
    case 'deactivated':
      where.deactivatedAt = { not: null }
      break
    default:
      // 'all' or nothing: no status rule.
      break
  }

  // A search finds a rider by name or phone, whatever the case and accents (spec 0025). The text is
  // split into words and every word must match the first name, the last name or the phone, so
  // "Giorgos Pap" finds Giorgos Papadopoulos although the two names are stored apart (decision 97.1).
  // `searchFold` is the database's folded copy of the names, the phone and the phone's digits; a
  // word that is a phone typed with separators ("24210-10009") also matches by its digits.
  const words = searchWords(filter.search)
  if (words.length > 0) {
    // A word also matches the riders found by its cross script key ("sofia" finds "Σοφία", row 261).
    where.AND = words.map((word) => {
      const asText: Prisma.CourierWhereInput = { searchFold: { contains: escapeLikeText(word) } }
      const ways = [asText]
      const digits = searchDigits(word)
      if (digits) ways.push({ searchFold: { contains: digits } })
      const ids = filter.crossScriptIds?.get(word) ?? []
      if (ids.length > 0) ways.push({ id: { in: ids } })
      return ways.length === 1 ? asText : { OR: ways }
    })
  }
  return where
}
