// Row 242 (decision run9.49): the delivery's estimated delivery time (`dropoffEta`) kept current, so the
// restaurant's order page reads one field that moves with the order. Only pages read this time: no
// matching, pay or fairness code does (checked when the row was built), and the moves happen in the
// same writes as the events that cause them (CREATED, READY_DELAYED, PICKED_UP), so the record already
// shows why it moved.
//
// The rule, in one line: before pickup the estimate is the ready time plus the route minutes; from
// pickup on it is the pickup moment plus the route minutes. The route minutes are the quote's
// `duration`, worked out when the order was priced.

import { errorSummaryForLog } from 'src/utils/errorForLog'

const MINUTE_MS = 60_000

// The route minutes as a usable number, or null when there are none (a failed read, a missing quote).
// Anything that is not a finite number counts as none, so a bad value can never write an invalid date.
export function usableRouteMinutes(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// A start moment plus the route minutes; null when the route minutes are not known.
export function etaFrom(start: Date, routeMinutes: number | null): Date | null {
  if (routeMinutes === null) return null
  return new Date(start.getTime() + routeMinutes * MINUTE_MS)
}

// The estimate after the restaurant moved its ready time to `nextReadyAt` by `minutes`.
// With the route minutes known: the new ready time plus them (this also fills an estimate that was null).
// Without them: the old estimate moved by the same minutes, or still null if there was none.
export function etaAfterDelay(
  eta: Date | null,
  nextReadyAt: Date,
  minutes: number,
  routeMinutes: number | null
): Date | null {
  if (routeMinutes !== null) return etaFrom(nextReadyAt, routeMinutes)
  return eta ? new Date(eta.getTime() + minutes * MINUTE_MS) : null
}

// What readRouteMinutes needs from its caller: a way to read a quote's route minutes, and a log to warn in.
// Plain interfaces rather than the repository and Nest's Logger, so any object with these methods fits.
interface RouteMinutesSource {
  findRouteMinutes(deliveryQuoteId: string): Promise<number | null>
}
interface WarningLog {
  warn(message: string): void
}

// Row 242 rulings (one helper where there were two copies): the route minutes the estimate is built from, or
// null. The estimate is only shown on pages, so a failed read must never stop an order, a delay or a pickup:
// it is logged and the caller leaves the estimate as it is.
export async function readRouteMinutes(
  source: RouteMinutesSource,
  deliveryQuoteId: string | null | undefined,
  logger: WarningLog
): Promise<number | null> {
  if (!deliveryQuoteId) return null
  try {
    return usableRouteMinutes(await source.findRouteMinutes(deliveryQuoteId))
  } catch (error) {
    logger.warn(`Could not read the route minutes of quote ${deliveryQuoteId}: ${errorSummaryForLog(error)}`)
    return null
  }
}
