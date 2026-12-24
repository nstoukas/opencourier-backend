import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common'
import { AuthedRequest } from 'src/core/models/AuthedRequest'
import { isAdmin, RESTAURANT_EMAIL_ADMIN_ONLY_MESSAGE } from 'src/domains/user/dashboard-login'

// Spec 0108 (AC-5): an email sent with Enable gives the restaurant a new login, so a dispatcher's is refused with 403.
// A guard and not a line in the route: Nest runs guards before it reads or checks the body, so this comes before every
// other answer (a badly written email's 400, an unknown restaurant's 404).
@Injectable()
export class RestaurantEmailAdminOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthedRequest>()
    // `unknown`: nothing has checked the body yet. No email, null and a blank one all count as none, as the route reads them.
    const email = (request.body as { email?: unknown } | undefined)?.email
    const sent = email !== undefined && email !== null && !(typeof email === 'string' && email.trim() === '')
    const user = request.currentUser
    if (sent && !(user && isAdmin(user))) throw new ForbiddenException(RESTAURANT_EMAIL_ADMIN_ONLY_MESSAGE)
    return true
  }
}
