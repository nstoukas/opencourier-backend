import { createParamDecorator, ExecutionContext } from '@nestjs/common'
import { AuthedRequest } from 'src/core/models/AuthedRequest'
import { SignedOutException } from 'src/errors'

// Spec 0117: `@CurrentLoginId()` hands a rider route the id of the sign in its token names, as AuthMiddleware checked it.
// A rider's token always names one by then. The refusal below is for a route used in another way by mistake.
export function currentLoginId(_: undefined, ctx: ExecutionContext): string {
  const loginId = ctx.switchToHttp().getRequest<AuthedRequest>().currentLoginId
  if (!loginId) throw new SignedOutException()
  return loginId
}

export const CurrentLoginId = createParamDecorator<undefined, ExecutionContext, string>(currentLoginId)
