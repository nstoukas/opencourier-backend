import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { positionMaxAgeOrOff } from 'src/domains/config/position-max-age'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryIssueRepository } from 'src/persistence/repositories/delivery-issue.repository'
import { DispatchBoardRepository } from 'src/persistence/repositories/dispatch-board.repository'
import { DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SosService } from 'src/services/sos/sos.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { OwedMoneyRepository } from 'src/persistence/repositories/owed-money.repository'
import { OWED_MONEY_SHOWN_FROM, oneDayBefore } from 'src/services/owed-money/owed-money'
import { OwedMoneyService } from 'src/services/owed-money/owed-money.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { ChatDomainService } from 'src/domains/chat/chat.domain.service'
import {
  AttentionRow,
  buildCards,
  buildMap,
  DispatchBoardCards,
  DispatchMap,
  moneyUnfinishedRows,
  offerUnansweredRows,
  orderAttentionRows,
  OwedMoneyForBoard,
  removalRequestRows,
  restaurantLateRows,
  riderReportRows,
  sosRows,
  todayBounds,
  unreadMessageRows,
  waitingForRiderRows,
} from './dispatch-board'

export type DispatchBoard = {
  generatedAt: Date
  cards: DispatchBoardCards
  attention: AttentionRow[]
  attentionMore: number
  map: DispatchMap
  dispatchStop: { active: boolean; until: Date | null }
}

// Spec 0109: the board is asked every 10 s, and money a day old does not change that fast.
const OWED_MONEY_KEPT_MS = 60_000

// The admin Dispatch board (spec 0034): one answer, asked for every 10 s. A new kind of row is one
// more function in `dispatch-board.ts` and one more line in the list below.
@Injectable()
export class DispatchBoardService {
  private readonly logger = new Logger(DispatchBoardService.name)
  private owedMoneyKept: { readAt: number; value: OwedMoneyForBoard } | null = null

  constructor(
    private readonly dispatchBoardRepository: DispatchBoardRepository,
    private readonly deliveryIssueRepository: DeliveryIssueRepository,
    private readonly deliveryDomainService: DeliveryDomainService,
    private readonly sosService: SosService,
    private readonly dispatchStopService: DispatchStopService,
    private readonly configDomainService: ConfigDomainService,
    private readonly removalRequestRepository: RemovalRequestRepository,
    private readonly chatDomainService: ChatDomainService,
    // Spec 0109: optional for the tests that build this service by hand; Nest always injects them.
    private readonly owedMoneyService?: OwedMoneyService,
    private readonly owedMoneyRepository?: OwedMoneyRepository,
    private readonly courierRepository?: CourierRepository
  ) {}

  // Spec 0109 (AC-9, AC-12): unfinished money, kept for a minute. A failed read gives no money rows and is not kept: the
  // SOS and the waiting orders must show whatever happens here.
  private async owedMoney(now: Date): Promise<OwedMoneyForBoard> {
    const nothing: OwedMoneyForBoard = { items: [], orders: [], riderNames: new Map() }
    if (!this.owedMoneyService || !this.owedMoneyRepository || !this.courierRepository) return nothing
    const kept = this.owedMoneyKept
    if (kept && now.getTime() - kept.readAt < OWED_MONEY_KEPT_MS) return kept.value
    try {
      const items = await this.owedMoneyService.findUnfinished(OWED_MONEY_SHOWN_FROM, oneDayBefore(now))
      // A Set keeps each id once: an order can have several items.
      const orders = await this.owedMoneyRepository.findOrdersForBoard([
        ...new Set(items.map((item) => item.deliveryId)),
      ])
      const riderIds = new Set(items.flatMap((item) => item.courierId ?? []))
      const riderNames = await this.courierRepository.findNamesByIds([...riderIds])
      const value = { items, orders, riderNames }
      this.owedMoneyKept = { readAt: now.getTime(), value }
      return value
    } catch (error) {
      this.logger.error(`The board could not read the unfinished money: ${errorSummaryForLog(error)}`)
      return nothing
    }
  }

  async getBoard(now: Date = new Date()): Promise<DispatchBoard> {
    const { start, end } = todayBounds(now)
    // Row 221: read the way matching reads it, so the board's free count follows the same rule.
    const positionMaxAgeMinutes = await positionMaxAgeOrOff(this.configDomainService.instanceConfig)
    const [live, couriers, delivered, issues, incidents, stop, offerTimingEnabled, removalRequests, unreadThreads] =
      await Promise.all([
        this.dispatchBoardRepository.findLiveDeliveries(),
        this.dispatchBoardRepository.findWorkingCouriers(positionMaxAgeMinutes),
        this.dispatchBoardRepository.findDroppedOffBetween(start, end),
        this.deliveryIssueRepository.findOpen(),
        this.sosService.listCurrent(),
        this.dispatchStopService.adminOverview(now),
        this.configDomainService.instanceConfig.getOfferTimingEnabled(),
        this.removalRequestRepository.findOpenForBoard(),
        this.chatDomainService.unreadThreadsForBoard(),
      ])
    const offerViews = await this.deliveryDomainService.getOfferViews(live)

    const { attention, attentionMore } = orderAttentionRows([
      ...sosRows(incidents),
      ...waitingForRiderRows(live, offerViews, offerTimingEnabled, now, stop.current !== null),
      // Spec 0069 (AC-2): the co-op's offerStuckMinutes marks a stuck offer.
      ...offerUnansweredRows(
        live,
        offerViews,
        now,
        await this.configDomainService.instanceConfig.getOfferStuckMinutes()
      ),
      ...restaurantLateRows(live, now),
      ...riderReportRows(issues),
      ...removalRequestRows(removalRequests),
      ...unreadMessageRows(unreadThreads),
      ...moneyUnfinishedRows(await this.owedMoney(now), now),
    ])

    return {
      generatedAt: now,
      cards: buildCards(live, couriers, delivered, now),
      attention,
      attentionMore,
      map: buildMap(live, couriers),
      dispatchStop: { active: stop.current !== null, until: stop.current?.endsAt ?? null },
    }
  }
}
