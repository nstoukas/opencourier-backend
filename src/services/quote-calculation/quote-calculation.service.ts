import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { IQuoteCalculationInput } from './interfaces/IQuoteCalculationInput'
import { IQuoteCalculationService } from './interfaces/IQuoteCalculationService'
import { EnumQuoteCalculationType } from 'src/shared-types/index'
import { ModuleRef } from '@nestjs/core'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryQuoteAmountResult } from './types/delivery-quote-amount-result.type'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class QuoteCalculationService implements IQuoteCalculationService, OnModuleInit {
  private readonly logger = new Logger(QuoteCalculationService.name)

  constructor(private readonly moduleRef: ModuleRef, private configDomainService: ConfigDomainService) {}

  // Spec 0074 (AC-3b): a stored pricing type that no longer exists (SURGE) is replaced by BY_DISTANCE
  // once, on the record. A failure here only logs: quotes already read such a value as BY_DISTANCE,
  // so the server must not refuse to start over it.
  async onModuleInit(): Promise<void> {
    try {
      await this.configDomainService.instanceConfig.replaceUnsupportedQuoteCalculationType()
    } catch (error) {
      this.logger.error(`Could not check the stored quoteCalculationType at startup: ${errorSummaryForLog(error)}`)
    }
  }

  async calculateDeliveryQuote(
    input: IQuoteCalculationInput,
    quoteCalculationType?: EnumQuoteCalculationType
  ): Promise<DeliveryQuoteAmountResult> {
    const implementation = await this.resolveClass(quoteCalculationType)

    return implementation.calculateDeliveryQuote(input)
  }

  private async resolveClass(quoteCalculationType?: EnumQuoteCalculationType): Promise<IQuoteCalculationService> {
    if (!quoteCalculationType) {
      quoteCalculationType = await this.getCalculationTypeFromDB()
    }

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!quoteCalculationType) {
      throw new Error('Quote calculation type not set')
    }

    try {
      const implementation = await this.moduleRef.resolve(quoteCalculationType)

      // check if the implementation implements IQuoteCalculationService
      if (!implementation.calculateDeliveryQuote) {
        throw new Error(`Calculation type ${quoteCalculationType} does not implement IQuoteCalculationService`)
      }

      return implementation
    } catch (error) {
      throw new Error(
        `Calculation type not found for ${quoteCalculationType}. Please check QuoteCalculationModule providers`
      )
    }
  }

  // Spec 0074 (AC-3): the reader only ever answers BY_DISTANCE or CUSTOM, so no check is needed here.
  async getCalculationTypeFromDB(): Promise<EnumQuoteCalculationType> {
    return this.configDomainService.instanceConfig.getQuoteCalculationTypeSetting()
  }
}
