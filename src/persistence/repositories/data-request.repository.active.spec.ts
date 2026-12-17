import { EnumErasedRecordType } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DataRequestRepository } from './data-request.repository'

// Spec 0078 slice 3, review rulings of 17 December (minor 4): the listing transaction gets a longer time limit, and
// writes its records in one fixed order, so two erases of the same phone wait for each other and never deadlock.
describe('DataRequestRepository (spec 0078, AC-17)', () => {
  test('inTransaction passes the time limit it is given, and none when it is not', async () => {
    const $transaction = jest.fn().mockImplementation(async (work: (tx: unknown) => unknown) => work({}))
    const repository = new DataRequestRepository({ $transaction } as unknown as PrismaService)
    const work = async () => 'done'

    await expect(repository.inTransaction(work, 60_000)).resolves.toBe('done')
    expect($transaction).toHaveBeenLastCalledWith(work, { timeout: 60_000 })

    await repository.inTransaction(work)
    expect($transaction).toHaveBeenLastCalledWith(work, undefined)
  })

  test('addRecords writes by type, then by id, whatever order it is given', async () => {
    const upsert = jest.fn().mockResolvedValue(undefined)
    const tx = { erasedRecord: { upsert } }
    const repository = new DataRequestRepository({} as PrismaService)
    const { DELIVERY, QUOTE, SAVED_CUSTOMER } = EnumErasedRecordType

    await repository.addRecords(
      'req-1',
      [
        { recordType: SAVED_CUSTOMER, recordId: 'sc-1' },
        { recordType: QUOTE, recordId: 'q-b' },
        { recordType: DELIVERY, recordId: 'd-z' },
        { recordType: QUOTE, recordId: 'q-a' },
        { recordType: DELIVERY, recordId: 'd-a' },
      ],
      tx as never
    )

    expect(upsert.mock.calls.map(([args]) => `${args.create.recordType} ${args.create.recordId}`)).toEqual([
      'DELIVERY d-a',
      'DELIVERY d-z',
      'QUOTE q-a',
      'QUOTE q-b',
      'SAVED_CUSTOMER sc-1',
    ])
  })

  test('a record an earlier request named moves to this one and waits again', async () => {
    const upsert = jest.fn().mockResolvedValue(undefined)
    const repository = new DataRequestRepository({} as PrismaService)
    await repository.addRecords('req-2', [{ recordType: EnumErasedRecordType.DELIVERY, recordId: 'd-1' }], {
      erasedRecord: { upsert },
    } as never)
    expect(upsert).toHaveBeenCalledWith({
      where: { recordType_recordId: { recordType: 'DELIVERY', recordId: 'd-1' } },
      create: { requestId: 'req-2', recordType: 'DELIVERY', recordId: 'd-1' },
      update: { requestId: 'req-2', erasedAt: null },
    })
  })
})
