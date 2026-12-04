import { applyDecorators, SetMetadata } from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { AUTH_ROUTE_THROTTLE } from 'src/constants'
import { addressTracker, COUNT_BY_ACCOUNT } from 'src/services/request-limit/request-limit'

// Spec 0065 (row 206): marks a public sign in or reset route. It is counted twice, whether or not a credential came
// with it: by the caller's address (30 a minute), then by the email it names from that address (3 a minute).
// `applyDecorators` bundles several decorators into one.
export const CountByAccount = () =>
  applyDecorators(
    SetMetadata(COUNT_BY_ACCOUNT, true),
    Throttle({ default: { ...AUTH_ROUTE_THROTTLE.default, getTracker: addressTracker } })
  )
