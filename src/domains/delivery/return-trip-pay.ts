import { roundMoney } from 'src/core/utils/money'

// Spec 0035 (AC-16): the trip back to the restaurant pays a share of the quote's distance fee, in cents. One function,
// so what is paid and what counts as still owed (spec 0109) can never disagree.
export function returnTripPay(distanceFee: number, percent: number): number {
  return roundMoney((distanceFee * percent) / 100)
}
