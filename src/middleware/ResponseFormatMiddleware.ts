import { Injectable, Logger, NestMiddleware } from '@nestjs/common'
import { Request, Response } from 'express'

@Injectable()
export class ResponseFormatMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ResponseFormatMiddleware.name)

  use(req: Request, res: Response, next: () => void) {
    const originalJson = res.json.bind(res) // Bind the original response method to `res`
    res.json = (body) => {
      const data = body ? body : {} // Use an empty object if no response body is provided

      //TODO: implement human readable errors in message in production, developer readable messages in dev.
      if (res.statusCode >= 400) {
        const newResponse = {
          error: true,
          result: [
            {
              code: data.code ?? 'ERROR',
              message: data.message,
              statusCode: res.statusCode,
              // The one extra field an error may carry: a saved customer's phone clash names the other
              // customer by id, so the restaurant's page can show it (spec 0005, AC-4). Named here
              // rather than copying every field, so no other error starts sending more than before.
              ...(data.conflictingCustomerId !== undefined && { conflictingCustomerId: data.conflictingCustomerId }),
              // A bill that names charges another bill already covers lists their ids, so the admin's
              // page can say which (spec 0036, AC-6). Charge ids only, nothing about a customer.
              ...(Array.isArray(data.alreadyBilled) && { alreadyBilled: data.alreadyBilled }),
              // The same for a bill that names waived charges (spec 0110, AC-13).
              ...(Array.isArray(data.waived) && { waived: data.waived }),
              // An admin assignment past a full box names the rider's held units and the order's units,
              // so the confirm dialog can show them (spec 0043, AC-6). Two numbers, nothing personal.
              ...(typeof data.heldUnits === 'number' && { heldUnits: data.heldUnits }),
              ...(typeof data.deliveryUnits === 'number' && { deliveryUnits: data.deliveryUnits }),
              // Spec 0054 (AC-6): the values of a coded refusal (a minute count, a time, a leg number), so the
              // app can say it in its reader's language. Without this line every `params` stopped here.
              ...(typeof data.params === 'object' && data.params !== null && { params: data.params }),
              // Spec 0055 (AC-7): an admin's finish for the rider that lost its race says whether it had already set
              // the rider Offline, so the admin page can say so. A yes or no, nothing personal.
              ...(typeof data.riderSetOffline === 'boolean' && { riderSetOffline: data.riderSetOffline }),
            },
          ],
        }
        return originalJson(newResponse) // Call the original response method with the new format
      } else {
        const newResponse = { error: false, result: data }
        return originalJson(newResponse) // Call the original response method with the new format
      }
    }
    next()
  }
}
