import { ConflictException, Injectable, Logger } from '@nestjs/common'
import { EnumHarshWeather } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { LocalDateTime, athensToUtc } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { adminLabel } from 'src/domains/user/admin-label'
import { WEATHER_SUPPLEMENT_SENTENCES, supplementNotice } from 'src/domains/weather-supplement/weather-supplement'
import * as errors from 'src/errors'
import { SentenceParams } from 'src/localization/coded-sentence'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import {
  WeatherSupplementRepository,
  WeatherSupplementWithChanges,
} from 'src/persistence/repositories/weather-supplement.repository'

// How many past periods the dashboard lists.
const PERIODS_SHOWN = 50

// What the dashboard reads about a period. Names are for the dashboard only (spec 0112, AC-7).
export type WeatherSupplementPeriod = {
  id: string
  weather: EnumHarshWeather
  percent: number
  startsAt: Date
  endsAt: Date | null
  endedAt: Date | null
  startedBy: string
  endedBy: string | null
  endChanges: Array<{ at: Date; from: Date | null; to: Date | null; by: string }>
}

// What a rider or a restaurant reads: never who switched it, and no id.
export type WeatherSupplementNotice = {
  weather: EnumHarshWeather
  percent: number
  startsAt: Date
  endsAt: Date | null
  message: string
  messageCode: string
  messageParams: SentenceParams
}

// Switching the harsh weather supplement on and off (spec 0112). It starts no work and sends nothing: the next price
// reads the period (DeliveryCalculationService), and a period that reaches its end is simply no longer on.
@Injectable()
export class WeatherSupplementService {
  private readonly logger = new Logger(WeatherSupplementService.name)

  constructor(
    private readonly weatherSupplementRepository: WeatherSupplementRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly userRepository: UserRepository
  ) {}

  async current(now = new Date()): Promise<{ percentSetting: number; current: WeatherSupplementPeriod | null }> {
    const [percentSetting, on] = await Promise.all([
      this.configDomainService.instanceConfig.getWeatherSupplementPercent(),
      this.weatherSupplementRepository.findOn(now),
    ])
    return { percentSetting, current: on ? await this.named(on) : null }
  }

  async periods(): Promise<WeatherSupplementPeriod[]> {
    return this.allNamed(await this.weatherSupplementRepository.findLatest(PERIODS_SHOWN))
  }

  async switchOn(
    input: { weather: EnumHarshWeather; endsOn?: LocalDateTime | null },
    adminUserId: string
  ): Promise<WeatherSupplementPeriod> {
    const endsAt = this.toUtcOrRefuse(input.endsOn)
    const written = await this.weatherSupplementRepository.switchOn(
      { weather: input.weather, endsAt, startedByUserId: adminUserId },
      () => this.configDomainService.instanceConfig.getWeatherSupplementPercent()
    )
    if (typeof written === 'string') throw this.refusal(written)
    this.logger.log(`Admin ${adminUserId} switched on harsh weather supplement ${written.id} at ${written.percent}%`)
    return this.named(written)
  }

  async changeEnd(id: string, endsOn: LocalDateTime | null, adminUserId: string): Promise<WeatherSupplementPeriod> {
    const written = await this.weatherSupplementRepository.changeEnd(id, this.toUtcOrRefuse(endsOn), adminUserId)
    if (typeof written === 'string') throw this.refusal(written)
    this.logger.log(`Admin ${adminUserId} set the end of harsh weather supplement ${id}`)
    return this.named(written)
  }

  async switchOff(id: string, adminUserId: string): Promise<WeatherSupplementPeriod> {
    const written = await this.weatherSupplementRepository.switchOff(id, adminUserId)
    if (typeof written === 'string') throw this.refusal(written)
    this.logger.log(`Admin ${adminUserId} switched off harsh weather supplement ${id}`)
    return this.named(written)
  }

  // The notice in `dispatch-state`, or null while it is off.
  async noticeFor(audience: 'courier' | 'partner', now: Date): Promise<WeatherSupplementNotice | null> {
    const on = await this.weatherSupplementRepository.findOn(now)
    if (!on) return null
    const sentence = supplementNotice(audience === 'courier' ? 'RIDER' : 'RESTAURANT', on)
    return {
      weather: on.weather,
      percent: on.percent,
      startsAt: on.startsAt,
      endsAt: on.endsAt,
      message: sentence.message,
      messageCode: sentence.code,
      messageParams: sentence.params,
    }
  }

  private refusal(reason: 'PERCENT_NOT_SET' | 'ALREADY_ON' | 'END_NOT_IN_FUTURE' | 'NOT_FOUND' | 'ALREADY_OFF') {
    switch (reason) {
      case 'PERCENT_NOT_SET':
        return new ConflictException(WEATHER_SUPPLEMENT_SENTENCES.percentNotSet)
      case 'ALREADY_ON':
        return new ConflictException(WEATHER_SUPPLEMENT_SENTENCES.alreadyOn)
      case 'ALREADY_OFF':
        return new ConflictException(WEATHER_SUPPLEMENT_SENTENCES.alreadyOff)
      case 'END_NOT_IN_FUTURE':
        return new errors.BadRequestException(WEATHER_SUPPLEMENT_SENTENCES.endNotInFuture)
      case 'NOT_FOUND':
        return new errors.NotFoundException(WEATHER_SUPPLEMENT_SENTENCES.notFound)
    }
  }

  // The end as an admin typed it, Athens time. None means until an admin switches it off.
  private toUtcOrRefuse(local: LocalDateTime | null | undefined): Date | null {
    if (!local) return null
    const at = athensToUtc(local)
    if (!at) throw new errors.BadRequestException(WEATHER_SUPPLEMENT_SENTENCES.noSuchTime)
    return at
  }

  private async named(period: WeatherSupplementWithChanges): Promise<WeatherSupplementPeriod> {
    const [named] = await this.allNamed([period])
    if (!named) throw new Error('A period was lost while naming its admins')
    return named
  }

  // Each period with its admins' names, read once for the whole list. An account that is gone shows its id.
  private async allNamed(periods: WeatherSupplementWithChanges[]): Promise<WeatherSupplementPeriod[]> {
    const ids = periods.flatMap((p) => [
      p.startedByUserId,
      ...(p.endedByUserId ? [p.endedByUserId] : []),
      ...p.endChanges.map((change) => change.changedByUserId),
    ])
    const admins = await this.userRepository.findAdminLogins([...new Set(ids)])
    const labels = new Map(admins.map((admin) => [admin.id, adminLabel(admin)]))
    const nameOf = (id: string) => labels.get(id) ?? id
    return periods.map((p) => ({
      id: p.id,
      weather: p.weather,
      percent: p.percent,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      endedAt: p.endedAt,
      startedBy: nameOf(p.startedByUserId),
      endedBy: p.endedByUserId ? nameOf(p.endedByUserId) : null,
      endChanges: p.endChanges.map((change) => ({
        at: change.createdAt,
        from: change.oldEndsAt,
        to: change.newEndsAt,
        by: nameOf(change.changedByUserId),
      })),
    }))
  }
}
