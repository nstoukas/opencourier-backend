import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryStatus,
  EnumSplitRequestStatus,
} from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  addCompensation,
  addDelivery,
  addRider,
  addSplitRequest,
  NOW,
  minutesAgo,
} from 'src/persistence/test-rows.spec'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CancelledJobsCourierService } from './cancelled-jobs.courier.service'

// Row 377 on a real Postgres: which split requests and pay rows the rider's cancelled jobs are read with.
describe('Row 377: cancelled jobs of a rider who left an unanswered split', () => {
  const database = freshDatabase()

  async function seed() {
    const { prisma } = database
    const rider = await addRider(prisma)
    const other = await addRider(prisma)
    const delivery = await addDelivery(prisma, {
      status: EnumDeliveryStatus.CANCELED,
      courierId: rider.id,
      cancelledAt: minutesAgo(10),
      cancelledBy: EnumCancelledBy.RESTAURANT,
      cancelledFromStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
    })
    const split = (courierId: string, status: EnumSplitRequestStatus) =>
      addSplitRequest(prisma, { deliveryId: delivery.id, courierId, status })
    const pay = (courierId: string, amount: number, reason: EnumCourierCompensationReason, splitWaitOf?: string) =>
      addCompensation(prisma, { deliveryId: delivery.id, courierId, amount, reason, splitWaitOf })
    const answer = async () => {
      // Only the read is under test, so the other three collaborators are not needed.
      const service = new CancelledJobsCourierService(new DeliveryRepository(prisma), {} as any, {} as any, {} as any)
      const jobs = await service.getMyCancelledJobs(rider.id, NOW)
      expect(jobs).toHaveLength(1)
      return jobs[0]!
    }
    return { riderId: rider.id, otherId: other.id, split, pay, answer }
  }

  it('reads the award and the wait of the left split, whatever other pay rows are there', async () => {
    const { riderId, split, pay, answer } = await seed()
    const left = await split(riderId, EnumSplitRequestStatus.LEFT)
    // Oldest first: the two waits are written before the award.
    await pay(riderId, 90, EnumCourierCompensationReason.WAITING)
    await pay(riderId, 120, EnumCourierCompensationReason.WAITING, left.id)
    await pay(riderId, 450, EnumCourierCompensationReason.CANCELLATION)

    expect(await answer()).toMatchObject({ leftSplit: true, payAmount: 450, splitWaitPayAmount: 120 })
  })

  it("counts only the left request's own wait, not that of an earlier refused one", async () => {
    const { riderId, split, pay, answer } = await seed()
    const refused = await split(riderId, EnumSplitRequestStatus.REFUSED)
    await pay(riderId, 60, EnumCourierCompensationReason.WAITING, refused.id)
    const left = await split(riderId, EnumSplitRequestStatus.LEFT)
    await pay(riderId, 120, EnumCourierCompensationReason.WAITING, left.id)
    await pay(riderId, 450, EnumCourierCompensationReason.CANCELLATION)

    expect(await answer()).toMatchObject({ leftSplit: true, splitWaitPayAmount: 120 })
  })

  it("never counts another rider's split request or its wait", async () => {
    const { riderId, otherId, split, pay, answer } = await seed()
    const theirs = await split(otherId, EnumSplitRequestStatus.LEFT)
    await pay(otherId, 120, EnumCourierCompensationReason.WAITING, theirs.id)
    await pay(riderId, 450, EnumCourierCompensationReason.CANCELLATION)

    expect(await answer()).toMatchObject({ leftSplit: false, payAmount: 450, splitWaitPayAmount: 0 })
  })

  it.each(Object.values(EnumSplitRequestStatus).filter((status) => status !== EnumSplitRequestStatus.LEFT))(
    'does not call a %s split request a left one, and counts none of its wait',
    async (status) => {
      const { riderId, split, pay, answer } = await seed()
      const request = await split(riderId, status)
      await pay(riderId, 120, EnumCourierCompensationReason.WAITING, request.id)
      await pay(riderId, 450, EnumCourierCompensationReason.CANCELLATION)

      expect(await answer()).toMatchObject({ leftSplit: false, payAmount: 450, splitWaitPayAmount: 0 })
    }
  )

  it('keeps payAmount null while only an ordinary restaurant wait is written', async () => {
    const { riderId, pay, answer } = await seed()
    await pay(riderId, 90, EnumCourierCompensationReason.WAITING)

    expect(await answer()).toMatchObject({ leftSplit: false, payAmount: null })
  })
})
