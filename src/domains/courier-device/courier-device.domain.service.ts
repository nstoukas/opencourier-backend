import { Injectable } from '@nestjs/common'
import { EnumDevicePlatform } from '@prisma/types'
import { SignedOutException } from 'src/errors'
import { isForeignKeyError } from 'src/prisma.util'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'

// A rider's phones, for offer push (spec 0003, AC-1). The app registers its token after login and
// whenever Firebase gives it a new one, and unregisters it on logout.
@Injectable()
export class CourierDeviceDomainService {
  constructor(private readonly courierDeviceRepository: CourierDeviceRepository) {}

  // `loginId`: the sign in of the phone that registers (spec 0117), so its alerts stop with it.
  async register(courierId: string, token: string, platform: EnumDevicePlatform, loginId: string): Promise<void> {
    try {
      await this.courierDeviceRepository.upsertForCourier(courierId, token, platform, loginId)
    } catch (error) {
      // Signed out from another phone since this request was let in.
      if (isForeignKeyError(error, 'CourierDevice_loginId_fkey')) throw new SignedOutException()
      throw error
    }
  }

  async unregister(courierId: string, token: string): Promise<void> {
    await this.courierDeviceRepository.deleteForCourier(courierId, token)
  }
}
