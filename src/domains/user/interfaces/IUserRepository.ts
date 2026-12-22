import { User } from '@prisma/types'

// Row 323: which restaurant's login an admin is about to change. `hadEmail`: it still had its email when it was checked,
// so an email missing at the write means an erase landed in between.
export interface RestaurantLogin {
  partnerId: string
  userId: string
  hadEmail: boolean
}

export interface IUserRepository {
  findById(userId: string): Promise<User>
}
