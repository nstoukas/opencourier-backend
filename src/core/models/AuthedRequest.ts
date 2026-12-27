import { Request } from 'express'
import { UserEntity } from '../../domains/user/entities/user.entity'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'

export interface AuthedRequest extends Request {
  currentUser?: UserEntity
  currentCourier?: CourierEntity
  currentPartner?: PartnerEntity
  // Spec 0117: which of the rider's signed in phones is asking (a CourierLogin id). Only on a rider's requests.
  currentLoginId?: string
}
