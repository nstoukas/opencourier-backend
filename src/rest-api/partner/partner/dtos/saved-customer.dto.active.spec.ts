import { DECORATORS } from '@nestjs/swagger/dist/constants'
import { SavedCustomer } from '@prisma/types'
import { SavedCustomerDto, SavedCustomerListDto, SavedCustomerSaveResultDto } from './saved-customer.dto'

describe('SavedCustomerDto (Spec 0016 AC-3)', () => {
  const baseCustomer: SavedCustomer = {
    id: 'cust-1',
    partnerId: 'partner-1',
    name: 'Nikos Dimas',
    phone: '+306912345678',
    notes: 'Ring bell twice',
    addressLine1: 'Iasonos 10',
    addressLine2: null,
    floor: '3rd',
    doorbell: 'Dimas',
    city: 'Volos',
    zipCode: '38221',
    latitude: 39.362,
    longitude: 22.945,
    formattedAddress: 'Iasonos 10, Volos',
    lastUsedAt: new Date('2026-11-01T10:00:00Z'),
    pinMovedByRiderAt: null,
    createdAt: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
  }

  it('returns floor and doorbell from the saved customer entity', () => {
    const dto = new SavedCustomerDto(baseCustomer)

    expect(dto.floor).toBe('3rd')
    expect(dto.doorbell).toBe('Dimas')
  })

  it('returns null when floor and doorbell are null', () => {
    const dto = new SavedCustomerDto({ ...baseCustomer, floor: null, doorbell: null })

    expect(dto.floor).toBeNull()
    expect(dto.doorbell).toBeNull()
  })

  // Row 99 (decision 99.1): the restaurant sees on a saved customer that a rider moved its pin, and when.
  it('carries pinMovedByRiderAt when a rider moved the pin', () => {
    const movedAt = new Date('2026-11-03T12:32:00Z')
    const dto = new SavedCustomerDto({ ...baseCustomer, pinMovedByRiderAt: movedAt })

    expect(dto.pinMovedByRiderAt).toEqual(movedAt)
    expect(JSON.parse(JSON.stringify(dto)).pinMovedByRiderAt).toBe('2026-11-03T12:32:00.000Z')
  })

  it('carries pinMovedByRiderAt as null when no rider moved the pin', () => {
    const dto = new SavedCustomerDto(baseCustomer)

    expect(dto).toHaveProperty('pinMovedByRiderAt')
    expect(dto.pinMovedByRiderAt).toBeNull()
    expect(JSON.parse(JSON.stringify(dto))).toHaveProperty('pinMovedByRiderAt', null)
  })

  it('carries pinMovedByRiderAt as null, never undefined, when the entity lacks it', () => {
    const { pinMovedByRiderAt: _omitted, ...withoutMark } = baseCustomer
    const dto = new SavedCustomerDto(withoutMark as SavedCustomer)

    expect(dto.pinMovedByRiderAt).toBeNull()
  })

  // Row 245: a saved customer added by hand is "never used" (lastUsedAt: null) until an order uses it.
  describe('lastUsedAt (Row 245)', () => {
    it('returns lastUsedAt as null (not undefined, not a Date, not 1970) for a never-used customer', () => {
      const dto = new SavedCustomerDto({ ...baseCustomer, lastUsedAt: null })

      expect(dto).toHaveProperty('lastUsedAt')
      expect(dto.lastUsedAt).toBeNull()
      expect(dto.lastUsedAt).not.toBeUndefined()
      expect(dto.lastUsedAt).not.toBeInstanceOf(Date)
      expect(JSON.parse(JSON.stringify(dto))).toHaveProperty('lastUsedAt', null)
    })

    it('returns lastUsedAt as the stored Date for a used customer', () => {
      const usedAt = new Date('2026-11-01T10:00:00Z')
      const dto = new SavedCustomerDto({ ...baseCustomer, lastUsedAt: usedAt })

      expect(dto.lastUsedAt).toEqual(usedAt)
      expect(JSON.parse(JSON.stringify(dto)).lastUsedAt).toBe('2026-11-01T10:00:00.000Z')
    })

    it('preserves lastUsedAt: null in SavedCustomerListDto and SavedCustomerSaveResultDto', () => {
      const neverUsed: SavedCustomer = { ...baseCustomer, lastUsedAt: null }

      const listDto = new SavedCustomerListDto({ items: [neverUsed], total: 1 })
      expect(listDto.items[0]?.lastUsedAt).toBeNull()
      expect(JSON.parse(JSON.stringify(listDto)).items[0].lastUsedAt).toBeNull()

      const saveDto = new SavedCustomerSaveResultDto({ customer: neverUsed, created: true })
      expect(saveDto.customer.lastUsedAt).toBeNull()
      expect(JSON.parse(JSON.stringify(saveDto)).customer.lastUsedAt).toBeNull()
    })

    it('declares lastUsedAt as nullable Date in Swagger @ApiProperty metadata', () => {
      // Reflect.getMetadata reads the options recorded by Nest Swagger's @ApiProperty(...) decorator.
      const meta = Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, SavedCustomerDto.prototype, 'lastUsedAt')

      expect(meta).toBeDefined()
      expect(meta.nullable).toBe(true)
      expect(meta.type).toBe(Date)
    })
  })
})
