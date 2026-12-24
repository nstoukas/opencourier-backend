import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { PARTNER_ENDED_STATUSES } from 'src/domains/delivery/ready-signals'
import { escapeLikeText, foldSearchText, withoutHash } from 'src/rest-api/common/search-fold'

// Spec 0097: the two tabs and the search of a restaurant's My Orders.

export const PARTNER_DELIVERY_STATES = ['open', 'ended'] as const
// `(typeof X)[number]` = one of the array's values: 'open' | 'ended'.
export type PartnerDeliveryState = (typeof PARTNER_DELIVERY_STATES)[number]

// The longest search text the list accepts, after trimming; longer is refused with a 400.
export const PARTNER_DELIVERY_SEARCH_MAX = 100

export interface PartnerDeliveryListFilter {
  state?: PartnerDeliveryState
  search?: string
}

/**
 * The filter as the restaurant sent it, or undefined when it sent none (AC-1, AC-3, AC-7). Read from the address and not
 * from the parsed query: QueryMiddleware turns a value that reads as JSON into a number or null, so the code "1e5" would
 * be searched as "100000".
 */
export function readPartnerListFilter(originalUrl: string): PartnerDeliveryListFilter | undefined {
  // URLSearchParams reads "a=1&b=2" into names and values, undoing the %20 kind of writing. `get` gives the first or null.
  // Everything after the first "?": a second one belongs to what was typed.
  const queryStart = originalUrl.indexOf('?')
  const params = new URLSearchParams(queryStart === -1 ? '' : originalUrl.slice(queryStart + 1))

  const state = params.get('state')
  // `find` gives back the array's own value, so the type is one of the two words and not any text.
  const knownState = PARTNER_DELIVERY_STATES.find((each) => each === state)
  if (state !== null && !knownState) {
    throw new BadRequestException(`state must be one of: ${PARTNER_DELIVERY_STATES.join(', ')}`)
  }

  const search = params.get('search')?.trim() ?? ''
  if (search.length > PARTNER_DELIVERY_SEARCH_MAX) {
    throw new BadRequestException(`search must be at most ${PARTNER_DELIVERY_SEARCH_MAX} characters`)
  }
  // Postgres takes no NUL character in a text and would fail with a 500.
  if (search.includes('\u0000')) {
    throw new BadRequestException('search must not contain a NUL character')
  }

  if (!knownState && !search) return undefined
  return { ...(knownState ? { state: knownState } : {}), ...(search ? { search } : {}) }
}

const CODE_LENGTH = 6
const MIN_CODE_PART = 3

// In SQL's LIKE `_` is any one character and `%` any run of them. An id the system made: "c" and 24 characters.
const SYSTEM_ID = `c${'_'.repeat(24)}`

/**
 * What the typed text finds (AC-3, AC-4). `searchFold` is the database's folded copy of three fields with a newline between
 * them: the reference, the customer's name, the restaurant's own name (spec 0025). The typed text never holds a newline, so
 * the newlines written into a pattern say in which field the match lies.
 */
export function partnerDeliverySearchWhere(search: string): Prisma.DeliveryWhereInput {
  const text = withoutHash(foldSearchText(search))
  const literal = escapeLikeText(text)

  const customerName: Prisma.DeliveryWhereInput = { searchFold: { contains: `\n%${literal}%\n` } }

  // The order form asks for no reference, so most orders hold a system id there, or "typed#id". A short text would hit
  // those by chance, and the restaurant never sees them, so only the typed part counts.
  const typedReference: Prisma.DeliveryWhereInput = {
    searchFold: { contains: `${literal}%\n%\n` },
    // Asked of the reference alone and not of `searchFold`: `_` matches a newline too, so there the 24 characters could
    // run on into the customer's name. "Begins with 25, but not with 26" is exactly 25 characters.
    NOT: [
      {
        AND: [
          { orderReference: { startsWith: SYSTEM_ID } },
          { NOT: { orderReference: { startsWith: `${SYSTEM_ID}_` } } },
        ],
      },
      { orderReference: { endsWith: `#${SYSTEM_ID}` } },
    ],
  }
  const typedBeforeId: Prisma.DeliveryWhereInput = {
    orderReference: { endsWith: `#${SYSTEM_ID}` },
    searchFold: { contains: `${literal}%#${SYSTEM_ID}\n%\n` },
  }

  const code = text.replace(/^#/, '').trim()
  // An id's last characters are random: one or two typed letters of a name would find other people's orders by chance.
  // A typed "#" says a code is meant.
  const meansCode = code.length >= MIN_CODE_PART || (code !== '' && text.startsWith('#'))
  const byCode: Prisma.DeliveryWhereInput[] = meansCode ? [{ id: { endsWith: escapeLikeText(code) } }] : []
  // The first letters of the code, so it is found while it is typed. An id holds only these characters.
  if (/^[a-z0-9]{3,5}$/.test(code)) {
    byCode.push({ id: { endsWith: code + '_'.repeat(CODE_LENGTH - code.length) } })
  }

  return { OR: [customerName, typedReference, typedBeforeId, ...byCode] }
}

/**
 * One tab (AC-1, AC-2). `openLegReferences` are the references of this restaurant's orders that still have an open leg: all
 * the legs of such an order stay in the open tab. A leg with no reference stands alone.
 */
export function partnerDeliveryStateWhere(
  state: PartnerDeliveryState,
  openLegReferences: string[]
): Prisma.DeliveryWhereInput {
  const isOpen: Prisma.DeliveryWhereInput = { status: { notIn: PARTNER_ENDED_STATUSES } }
  if (state === 'open') {
    return { OR: [isOpen, { legNumber: { not: null }, orderReference: { in: openLegReferences } }] }
  }
  return {
    status: { in: PARTNER_ENDED_STATUSES },
    // The two nulls are named: in SQL "not in the list" is neither true nor false for a null, and the row would be lost.
    OR: [{ legNumber: null }, { orderReference: null }, { orderReference: { notIn: openLegReferences } }],
  }
}

// This restaurant's open legs, to learn which orders are still open.
export function openLegsWhere(partnerId: string): Prisma.DeliveryWhereInput {
  return {
    partnerId,
    status: { notIn: PARTNER_ENDED_STATUSES },
    legNumber: { not: null },
    orderReference: { not: null },
  }
}
