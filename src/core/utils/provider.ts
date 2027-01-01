import { Abstract, Type } from '@nestjs/common'

export function useProvideClass<P, C extends P>(provide: Abstract<P>, useClass: Type<C>) {
  return { provide, useClass }
}
