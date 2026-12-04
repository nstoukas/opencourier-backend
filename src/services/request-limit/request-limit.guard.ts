import { Injectable } from '@nestjs/common'
import { ThrottlerGuard } from '@nestjs/throttler'
import { userOrAddressTracker } from './request-limit'

// Spec 0065 (row 206): the throttler library counts by address unless told otherwise. `extends ThrottlerGuard` keeps
// everything it does and replaces only what a request is counted by: the signed in user, else the address.
@Injectable()
export class RequestLimitGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    return Promise.resolve(userOrAddressTracker(req))
  }
}
