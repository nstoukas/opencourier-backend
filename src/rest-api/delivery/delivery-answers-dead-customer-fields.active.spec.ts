import { EnumDeliveryStatus } from '@prisma/types'
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { DeliveryAdminDto } from './admin/dtos/delivery.admin.dto'
import { DeliveryCourierDto } from './courier/dtos/delivery.courier.dto'
import { DeliveryPartnerDto } from './partner/dtos/delivery.partner.dto'

// Row 285: the admin, courier and partner delivery answers declared `customerName` and `customerPhoneNumber`, which
// nothing ever filled, so admin showed a blank Customer line. The real ones are `dropoffName` and `dropoffPhoneNumber`.
const DEAD_FIELDS = ['customerName', 'customerPhoneNumber']

// Every property a class in this file declares, its API decorator or not.
function declaredFields(file: string): string[] {
  const text = fs.readFileSync(path.join(__dirname, file), 'utf8')
  return ts
    .createSourceFile(file, text, ts.ScriptTarget.ES2020)
    .statements.filter(ts.isClassDeclaration)
    .flatMap((node) => [...node.members])
    .filter(ts.isPropertyDeclaration)
    .map((member) => (member.name as ts.Identifier).text)
}

describe("Row 285: no delivery answer declares a customer's name or phone it never fills", () => {
  const answers: [string, string, new (...args: any[]) => any][] = [
    ['admin', 'admin/dtos/delivery.admin.dto.ts', DeliveryAdminDto],
    ['courier', 'courier/dtos/delivery.courier.dto.ts', DeliveryCourierDto],
    ['partner', 'partner/dtos/delivery.partner.dto.ts', DeliveryPartnerDto],
  ]

  test.each(answers)('the %s answer declares neither, in its class or in the API description', (_audience, file, dto) => {
    const inClass = declaredFields(file)
    // What @ApiProperty registered, which the generated apps' clients are made from. Names come with a colon in front.
    const inApi: string[] = (Reflect.getMetadata('swagger/apiModelPropertiesArray', dto.prototype) ?? []).map(
      (name: string) => name.replace(/^:/, '')
    )

    expect(inClass).toEqual(expect.arrayContaining(['id', 'status', 'customerErasedAt']))
    expect(inApi).toEqual(expect.arrayContaining(['id', 'status', 'customerErasedAt']))
    expect(inClass.filter((name) => DEAD_FIELDS.includes(name))).toEqual([])
    expect(inApi.filter((name) => DEAD_FIELDS.includes(name))).toEqual([])
  })

  test.each(answers)('the %s answer carries the customer in dropoffName and dropoffPhoneNumber', (_audience, _file, dto) => {
    // On the way: the rider's answer carries the customer only while they hold the order.
    const delivery = new DeliveryEntity({
      id: 'del-1',
      status: EnumDeliveryStatus.ON_THE_WAY,
      dropoffName: 'Maria',
      dropoffPhoneNumber: '+306912345678',
    } as any)
    const place = new LocationEntity({ id: 'loc-1', latitude: 39.36, longitude: 22.94 } as any)

    const answer = JSON.parse(
      JSON.stringify(new dto(delivery, { courierWithSettings: null, pickupLocation: place, dropoffLocation: place }))
    )

    const customer = answer.dropoff ?? answer
    expect(customer.dropoffName).toBe('Maria')
    expect(customer.dropoffPhoneNumber).toBe('+306912345678')
    for (const name of DEAD_FIELDS) expect(answer).not.toHaveProperty(name)
  })
})
