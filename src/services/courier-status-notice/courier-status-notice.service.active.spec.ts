import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import {
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumStripeAccountStatus,
  EnumUserRole,
} from '@prisma/types'
import { COURIER_STATUS_NOTICE_WAIT_MS, PUSH_DEFAULT_TTL_SECONDS } from 'src/constants'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { AblyDispatcher } from 'src/integrations/ably/ably.dispatcher'
import { AblyService } from 'src/integrations/ably/ably.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { PushNotificationService, PushSendResult } from 'src/services/pushNotification/pushNotification.service'
import { AdminSocketGateway } from 'src/services/socketio/admin-socket.gateway'
import { SocketIODispatcher } from 'src/services/socketio/socketio.dispatcher'
import { SocketIOService } from 'src/services/socketio/socketio.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import {
  CourierStatusChangedMessage,
  NotificationEventType,
  courierNotificationChannel,
} from 'src/shared-types/notification'
import { CourierStatusNoticeService, STATUS_NOTICE_CAUSES } from './courier-status-notice.service'

// Spec 0066 (row 209), AC-6:
// - CourierStatusNoticeService.afterChange sends COURIER_STATUS_CHANGED live (to userId) and by data-only push
//   only when result.changed is true and cause is ADMIN or LAST_CALL_ACCEPTED.
// - Never sends for RIDER, SYSTEM_START, CUT_OFF, DEACTIVATED, or unchanged status.
// - Never throws; a failing dispatcher or push is logged and the other copy is still sent.
// - OfferPushService.sendCourierStatusChanged sends string data payload with default TTL.
// - SocketIODispatcher and AblyDispatcher publish COURIER_STATUS_CHANGED on COURIER:<userId> and log status only.
// - Every ADMIN / LAST_CALL_ACCEPTED caller of changeStatus calls afterChange, enforced by an AST guard over src/.
describe('CourierStatusNoticeService, dispatchers, push, callers, and guard (Spec 0066, AC-6)', () => {
  const changedAt = new Date('2026-12-04T02:15:00.000Z')
  const changedAtIso = changedAt.toISOString()

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('CourierStatusNoticeService.afterChange', () => {
    let service: CourierStatusNoticeService
    let mockCourierRepository: { findByIdOrThrow: jest.Mock }
    let mockWebsocketDispatcher: { sendCourierStatusChanged: jest.Mock }
    let mockOfferPushService: { sendCourierStatusChanged: jest.Mock }

    beforeEach(() => {
      mockCourierRepository = {
        findByIdOrThrow: jest.fn().mockResolvedValue({ id: 'courier-1', userId: 'user-rider-1' }),
      }
      mockWebsocketDispatcher = {
        sendCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
      }
      mockOfferPushService = {
        sendCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
      }
      service = new CourierStatusNoticeService(
        mockCourierRepository as unknown as CourierRepository,
        mockWebsocketDispatcher as unknown as WebsocketDispatcher,
        mockOfferPushService as unknown as OfferPushService
      )
    })

    it('STATUS_NOTICE_CAUSES contains exactly ADMIN and LAST_CALL_ACCEPTED', () => {
      expect([...STATUS_NOTICE_CAUSES].sort()).toEqual(
        [EnumCourierStatusChangeCause.ADMIN, EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED].sort()
      )
    })

    it.each([EnumCourierStatusChangeCause.ADMIN, EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED])(
      'sends live notice to courier userId and data push to courierId when changed is true and cause is %s',
      async (cause) => {
        await service.afterChange('courier-1', EnumCourierStatus.OFFLINE, cause, {
          changed: true,
          fromStatus: EnumCourierStatus.ONLINE,
          changedAt,
        })

        const expectedMessage: CourierStatusChangedMessage = {
          status: EnumCourierStatus.OFFLINE,
          changedAt: changedAtIso,
        }
        expect(mockCourierRepository.findByIdOrThrow).toHaveBeenCalledWith('courier-1')
        expect(mockWebsocketDispatcher.sendCourierStatusChanged).toHaveBeenCalledTimes(1)
        expect(mockWebsocketDispatcher.sendCourierStatusChanged).toHaveBeenCalledWith('user-rider-1', expectedMessage)
        expect(mockOfferPushService.sendCourierStatusChanged).toHaveBeenCalledTimes(1)
        expect(mockOfferPushService.sendCourierStatusChanged).toHaveBeenCalledWith('courier-1', expectedMessage)

        // Privacy: payload sent to both channels carries only status and changedAt, never the cause or any admin id.
        const liveMessage = mockWebsocketDispatcher.sendCourierStatusChanged.mock.calls[0]?.[1]
        const pushMessage = mockOfferPushService.sendCourierStatusChanged.mock.calls[0]?.[1]
        expect(Object.keys(liveMessage).sort()).toEqual(['changedAt', 'status'])
        expect(Object.keys(pushMessage).sort()).toEqual(['changedAt', 'status'])
      }
    )

    it.each([
      EnumCourierStatusChangeCause.RIDER,
      EnumCourierStatusChangeCause.SYSTEM_START,
      EnumCourierStatusChangeCause.CUT_OFF,
      EnumCourierStatusChangeCause.DEACTIVATED,
    ])('sends nothing for cause %s even when changed is true', async (cause) => {
      await service.afterChange('courier-1', EnumCourierStatus.OFFLINE, cause, {
        changed: true,
        fromStatus: EnumCourierStatus.ONLINE,
        changedAt,
      })

      expect(mockCourierRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendCourierStatusChanged).not.toHaveBeenCalled()
      expect(mockOfferPushService.sendCourierStatusChanged).not.toHaveBeenCalled()
    })

    it.each([EnumCourierStatusChangeCause.ADMIN, EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED])(
      'sends nothing when result.changed is false (cause %s)',
      async (cause) => {
        await service.afterChange('courier-1', EnumCourierStatus.OFFLINE, cause, {
          changed: false,
          fromStatus: EnumCourierStatus.OFFLINE,
        })

        expect(mockCourierRepository.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockWebsocketDispatcher.sendCourierStatusChanged).not.toHaveBeenCalled()
        expect(mockOfferPushService.sendCourierStatusChanged).not.toHaveBeenCalled()
      }
    )

    it('never throws and logs a warning by courierId and status when findByIdOrThrow fails', async () => {
      mockCourierRepository.findByIdOrThrow.mockRejectedValueOnce(new Error('DB lookup failed'))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      await expect(
        service.afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
          changed: true,
          fromStatus: EnumCourierStatus.ONLINE,
          changedAt,
        })
      ).resolves.toBeUndefined()

      expect(mockWebsocketDispatcher.sendCourierStatusChanged).not.toHaveBeenCalled()
      expect(mockOfferPushService.sendCourierStatusChanged).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain('courier-1')
      expect(warnSpy.mock.calls[0]?.[0]).toContain(EnumCourierStatus.OFFLINE)
    })

    it('never throws, still sends push, and logs when the websocket dispatcher fails', async () => {
      mockWebsocketDispatcher.sendCourierStatusChanged.mockRejectedValueOnce(new Error('Socket down'))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
          changed: true,
          fromStatus: EnumCourierStatus.ONLINE,
          changedAt,
        })
      ).resolves.toBeUndefined()

      // The other channel (push) must still be sent.
      expect(mockOfferPushService.sendCourierStatusChanged).toHaveBeenCalledTimes(1)
      // Spec 0066 invariant: a failing notice send is logged by ids and status, never silently dropped.
      expect(warnSpy.mock.calls.length + errorSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    it('never throws, still sends live notice, and logs when OfferPushService fails', async () => {
      mockOfferPushService.sendCourierStatusChanged.mockRejectedValueOnce(new Error('FCM rejected'))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
          changed: true,
          fromStatus: EnumCourierStatus.ONLINE,
          changedAt,
        })
      ).resolves.toBeUndefined()

      // The other channel (live socket) must still be sent.
      expect(mockWebsocketDispatcher.sendCourierStatusChanged).toHaveBeenCalledTimes(1)
      // Spec 0066 invariant: a failing notice send is logged by ids and status, never silently dropped.
      expect(warnSpy.mock.calls.length + errorSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    it('logs and still sends the live copy when OfferPushService throws synchronously', async () => {
      mockOfferPushService.sendCourierStatusChanged.mockImplementationOnce(() => {
        throw new Error('FCM sync failure')
      })
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      await expect(
        service.afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
          changed: true,
          fromStatus: EnumCourierStatus.ONLINE,
          changedAt,
        })
      ).resolves.toBeUndefined()

      expect(mockWebsocketDispatcher.sendCourierStatusChanged).toHaveBeenCalledTimes(1)
      expect(mockWebsocketDispatcher.sendCourierStatusChanged).toHaveBeenCalledWith('user-rider-1', {
        status: EnumCourierStatus.OFFLINE,
        changedAt: changedAtIso,
      })
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain('Status push for courier courier-1 (OFFLINE) failed')
      expect(warnSpy.mock.calls[0]?.[0]).toContain('FCM sync failure')
    })

    it.each(['push', 'dispatcher'] as const)(
      'returns after COURIER_STATUS_NOTICE_WAIT_MS when %s never settles, logs "still sending", and clears its timer',
      async (hangingChannel) => {
        jest.useFakeTimers()
        const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout')
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
        const neverSettles = new Promise<void>(() => undefined)
        // Drain queued Promise callbacks so findByIdOrThrow finishes and registers the race timer.
        const flushMicrotasks = async () => {
          for (let i = 0; i < 6; i += 1) await Promise.resolve()
        }

        if (hangingChannel === 'push') {
          mockOfferPushService.sendCourierStatusChanged.mockReturnValueOnce(neverSettles)
        } else {
          mockWebsocketDispatcher.sendCourierStatusChanged.mockReturnValueOnce(neverSettles)
        }

        let finished = false
        const pending = service
          .afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
            changed: true,
            fromStatus: EnumCourierStatus.ONLINE,
            changedAt,
          })
          .then(() => {
            finished = true
          })

        await flushMicrotasks()
        // Advancing just short of the wait bound must keep afterChange waiting with no warning yet.
        jest.advanceTimersByTime(COURIER_STATUS_NOTICE_WAIT_MS - 1)
        await flushMicrotasks()
        expect(finished).toBe(false)
        expect(warnSpy).not.toHaveBeenCalled()

        // Reaching COURIER_STATUS_NOTICE_WAIT_MS ends the wait, logs the warning, and clears the timer.
        jest.advanceTimersByTime(1)
        await pending

        expect(finished).toBe(true)
        expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy.mock.calls[0]?.[0]).toContain('still sending')
        expect(warnSpy.mock.calls[0]?.[0]).toContain(String(COURIER_STATUS_NOTICE_WAIT_MS))
        expect(warnSpy.mock.calls[0]?.[0]).toContain('courier-1')
        expect(warnSpy.mock.calls[0]?.[0]).toContain(EnumCourierStatus.OFFLINE)
      }
    )

    it('still logs a copy that rejects after COURIER_STATUS_NOTICE_WAIT_MS has elapsed', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      }
      let rejectPush!: (error: Error) => void
      const slowPush = new Promise<void>((_, reject) => {
        rejectPush = reject
      })
      mockOfferPushService.sendCourierStatusChanged.mockReturnValueOnce(slowPush)

      const pending = service.afterChange('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, {
        changed: true,
        fromStatus: EnumCourierStatus.ONLINE,
        changedAt,
      })

      await flushMicrotasks()
      jest.advanceTimersByTime(COURIER_STATUS_NOTICE_WAIT_MS)
      await pending

      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain('still sending')

      // Rejecting the push after afterChange already returned must still be logged by the attached handler.
      rejectPush(new Error('FCM late rejection'))
      await flushMicrotasks()

      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy.mock.calls[1]?.[0]).toContain('Status push for courier courier-1 (OFFLINE) failed')
      expect(warnSpy.mock.calls[1]?.[0]).toContain('FCM late rejection')
    })
  })

  describe('OfferPushService.sendCourierStatusChanged (AC-6)', () => {
    let offerPushService: OfferPushService
    let mockPushNotificationService: { isEnabled: jest.Mock; sendData: jest.Mock }
    let mockCourierDeviceRepository: { findTokensForCourier: jest.Mock; deleteByTokens: jest.Mock }

    beforeEach(() => {
      mockPushNotificationService = {
        isEnabled: jest.fn().mockReturnValue(true),
        sendData: jest.fn().mockResolvedValue({ deadTokens: [], failureCodes: [] } as PushSendResult),
      }
      mockCourierDeviceRepository = {
        findTokensForCourier: jest.fn().mockResolvedValue(['token-1', 'token-2']),
        deleteByTokens: jest.fn().mockResolvedValue(1),
      }
      offerPushService = new OfferPushService(
        mockPushNotificationService as unknown as PushNotificationService,
        mockCourierDeviceRepository as any,
        {} as any,
        {} as any,
        { registerTaskHandler: jest.fn() } as any,
        {} as any,
        {} as any
      )
    })

    it('sends data-only push with string fields type, status, changedAt and default TTL', async () => {
      await offerPushService.sendCourierStatusChanged('courier-1', {
        status: EnumCourierStatus.OFFLINE,
        changedAt: changedAtIso,
      })

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-1', 'token-2'],
        {
          type: NotificationEventType.COURIER_STATUS_CHANGED,
          status: EnumCourierStatus.OFFLINE,
          changedAt: changedAtIso,
        },
        PUSH_DEFAULT_TTL_SECONDS
      )
      const data = mockPushNotificationService.sendData.mock.calls[0]?.[1] as Record<string, unknown>
      for (const value of Object.values(data)) {
        expect(typeof value).toBe('string')
      }
    })

    it('removes dead tokens returned by pushNotificationService.sendData', async () => {
      mockPushNotificationService.sendData.mockResolvedValueOnce({
        deadTokens: ['token-1'],
        failureCodes: [],
      })

      await offerPushService.sendCourierStatusChanged('courier-1', {
        status: EnumCourierStatus.ONLINE,
        changedAt: changedAtIso,
      })

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-1'])
    })

    it('does nothing when push is disabled or rider has no device tokens', async () => {
      mockPushNotificationService.isEnabled.mockReturnValueOnce(false)
      await offerPushService.sendCourierStatusChanged('courier-1', {
        status: EnumCourierStatus.OFFLINE,
        changedAt: changedAtIso,
      })
      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()

      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])
      await offerPushService.sendCourierStatusChanged('courier-1', {
        status: EnumCourierStatus.OFFLINE,
        changedAt: changedAtIso,
      })
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    it('catches and logs errors without throwing', async () => {
      mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM timeout'))
      const errorSpy = jest.spyOn((offerPushService as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        offerPushService.sendCourierStatusChanged('courier-1', {
          status: EnumCourierStatus.OFFLINE,
          changedAt: changedAtIso,
        })
      ).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0]?.[0]).toContain('courier-1')
    })
  })

  describe('SocketIODispatcher and AblyDispatcher publish COURIER_STATUS_CHANGED (AC-6)', () => {
    const message: CourierStatusChangedMessage = {
      status: EnumCourierStatus.OFFLINE,
      changedAt: changedAtIso,
    }

    it('SocketIODispatcher publishes COURIER_STATUS_CHANGED on COURIER:<userId> and logs status only', async () => {
      const socketIOService = new SocketIOService()
      const adminSocketGateway = new AdminSocketGateway()
      const dispatcher = new SocketIODispatcher(socketIOService, adminSocketGateway)
      const publishSpy = jest.spyOn(socketIOService, 'publishMessage').mockImplementation(() => undefined)
      const logSpy = jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => undefined)

      await dispatcher.sendCourierStatusChanged('user-sio-1', message)

      expect(NotificationEventType.COURIER_STATUS_CHANGED).toBe('COURIER_STATUS_CHANGED')
      expect(publishSpy).toHaveBeenCalledWith(
        courierNotificationChannel('user-sio-1'),
        NotificationEventType.COURIER_STATUS_CHANGED,
        message
      )
      expect(logSpy).toHaveBeenCalledWith('emitting COURIER_STATUS_CHANGED (OFFLINE)')
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).not.toContain('user-sio-1')
      expect(logged).not.toContain(changedAtIso)
    })

    it('AblyDispatcher publishes COURIER_STATUS_CHANGED on COURIER:<userId> and logs status only', async () => {
      const mockChannel = { publish: jest.fn().mockResolvedValue(undefined) }
      const mockAblyService = { getChannel: jest.fn().mockReturnValue(mockChannel) } as unknown as AblyService
      const dispatcher = new AblyDispatcher(mockAblyService)
      const logSpy = jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => undefined)

      await dispatcher.sendCourierStatusChanged('user-ably-1', message)

      expect(mockAblyService.getChannel).toHaveBeenCalledWith(courierNotificationChannel('user-ably-1'))
      expect(mockChannel.publish).toHaveBeenCalledWith(NotificationEventType.COURIER_STATUS_CHANGED, message)
      expect(logSpy).toHaveBeenCalledWith('emitting COURIER_STATUS_CHANGED (OFFLINE)')
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).not.toContain('user-ably-1')
      expect(logged).not.toContain(changedAtIso)
    })
  })

  describe('Callers of changeStatus wire afterChange with their cause (AC-6)', () => {
    it('CourierAccountService.editByAdmin and reactivate call afterChange before handleCourierStatusChanged, even if handleCourierStatusChanged throws', async () => {
      const changedResult = { changed: true, fromStatus: EnumCourierStatus.ONLINE, changedAt }
      const callOrder: string[] = []
      const mockNotice = {
        afterChange: jest.fn().mockImplementation(async () => {
          callOrder.push('afterChange')
        }),
      }
      const mockHandleStatusChanged = jest.fn().mockImplementation(async () => {
        callOrder.push('handleCourierStatusChanged')
      })
      const mockCourierDomain = {
        changeStatus: jest.fn().mockImplementation(async () => {
          callOrder.push('changeStatus')
          return changedResult
        }),
        getByIdOrThrow: jest.fn().mockResolvedValue(
          new CourierEntity({
            id: 'courier-1',
            node_uri: null,
            firstName: 'Nikos',
            lastName: 'Rider',
            phoneNumber: '+306900000000',
            status: EnumCourierStatus.OFFLINE,
            deliverySetting: EnumCourierDeliverySetting.MANUAL,
            rejectedOffers: [],
            stripeAccountId: null,
            stripeAccountStatus: EnumStripeAccountStatus.PENDING,
            userId: 'user-1',
            createdAt: new Date('2026-01-01T10:00:00Z'),
            updatedAt: new Date('2026-01-01T10:00:00Z'),
            deactivatedAt: null,
          })
        ),
      }
      const tx = { courier: { update: jest.fn() }, user: { update: jest.fn() } }
      const prisma = {
        courier: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'courier-1',
            firstName: 'Nikos',
            lastName: 'Rider',
            phoneNumber: '+306900000000',
            status: EnumCourierStatus.ONLINE,
            deliverySetting: EnumCourierDeliverySetting.MANUAL,
            deactivatedAt: null,
            emergencyContactName: null,
            emergencyContactPhone: null,
            userId: 'user-1',
            user: { id: 'user-1', email: 'nikos@coop.gr', role: [EnumUserRole.COURIER] },
          }),
        },
        $transaction: jest.fn((work: (c: typeof tx) => unknown) => work(tx)),
      }
      const accountService = new CourierAccountService(
        {
          reactivate: jest.fn().mockResolvedValue({ outcome: 'DONE', userId: 'user-1' }),
          // Spec 0078 (AC-18): the rider still has a login.
          hasLogin: jest.fn().mockResolvedValue(true),
          record: jest.fn().mockResolvedValue(undefined),
        } as any,
        { findByPhoneNumber: jest.fn().mockResolvedValue(null) } as any,
        mockCourierDomain as any,
        { findUserWithEmailIgnoringCase: jest.fn().mockResolvedValue(null) } as any,
        {} as any,
        {} as any,
        {} as any,
        { handleCourierStatusChanged: mockHandleStatusChanged } as any,
        {} as any,
        {} as any,
        { delete: jest.fn() } as any,
        { isConfigured: jest.fn().mockReturnValue(false) } as any,
        {} as any,
        prisma as any,
        mockNotice as unknown as CourierStatusNoticeService
      )

      // 1) editByAdmin: changeStatus -> afterChange -> handleCourierStatusChanged
      await accountService.editByAdmin('courier-1', { status: EnumCourierStatus.OFFLINE }, 'admin-1')
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        changedResult
      )
      expect(callOrder).toEqual(['changeStatus', 'afterChange', 'handleCourierStatusChanged'])

      // 2) editByAdmin when handleCourierStatusChanged throws: the notice was still sent first.
      callOrder.length = 0
      mockNotice.afterChange.mockClear()
      mockHandleStatusChanged.mockRejectedValueOnce(new Error('Offer cleanup failed'))
      await expect(
        accountService.editByAdmin('courier-1', { status: EnumCourierStatus.OFFLINE }, 'admin-1')
      ).rejects.toThrow('Offer cleanup failed')
      expect(mockNotice.afterChange).toHaveBeenCalledTimes(1)
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        changedResult
      )

      // 3) reactivate: changeStatus -> afterChange -> handleCourierStatusChanged
      callOrder.length = 0
      mockNotice.afterChange.mockClear()
      await accountService.reactivate('courier-1', 'admin-1', null)
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        changedResult
      )
      expect(callOrder).toEqual(['changeStatus', 'afterChange', 'handleCourierStatusChanged'])

      // 4) reactivate when handleCourierStatusChanged throws: the notice was still sent first.
      callOrder.length = 0
      mockNotice.afterChange.mockClear()
      jest.spyOn((accountService as any).logger, 'error').mockImplementation(() => undefined)
      mockHandleStatusChanged.mockRejectedValueOnce(new Error('Offer cleanup failed'))
      await accountService.reactivate('courier-1', 'admin-1', null)
      expect(mockNotice.afterChange).toHaveBeenCalledTimes(1)
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        changedResult
      )
    })

    it('DeliveryDomainService.finishForRider calls afterChange with ADMIN when setRiderOffline is true, and not when false', async () => {
      const changedResult = { changed: true, fromStatus: EnumCourierStatus.ONLINE, changedAt }
      const mockNotice = { afterChange: jest.fn().mockResolvedValue(undefined) }
      const mockCourierRepo = {
        changeStatus: jest.fn().mockResolvedValue(changedResult),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      }
      const deliveredAt = new Date('2026-12-04T02:10:00.000Z')
      jest.spyOn(Date, 'now').mockReturnValue(deliveredAt.getTime() + 1000)

      const deliveryDomainService = new DeliveryDomainService(
        {
          findByIdOrThrow: jest.fn().mockResolvedValue({
            id: 'del-fin-1',
            status: EnumDeliveryStatus.PICKED_UP,
            courierId: 'courier-fin-1',
            createdAt: new Date('2026-12-04T01:00:00.000Z'),
          }),
        } as any,
        {} as any,
        {} as any,
        {
          latestJobStepOccurredAt: jest.fn().mockResolvedValue(new Date('2026-12-04T02:00:00.000Z')),
          handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
          processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
          adminFinishLanded: jest.fn().mockResolvedValue(true),
          adminFinishBroke: jest.fn().mockResolvedValue(false),
          notifyJobFinishedByDispatch: jest.fn().mockResolvedValue(undefined),
        } as any,
        mockCourierRepo as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        mockNotice as unknown as CourierStatusNoticeService
      )

      const admin = { id: 'admin-1', email: 'admin@coop.gr', username: 'admin' }

      await deliveryDomainService.finishForRider(
        'del-fin-1',
        { reason: 'Phone battery died', deliveredAt, setRiderOffline: true },
        admin
      )
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-fin-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        changedResult
      )

      mockNotice.afterChange.mockClear()

      await deliveryDomainService.finishForRider(
        'del-fin-1',
        { reason: 'Phone battery died', deliveredAt, setRiderOffline: false },
        admin
      )
      expect(mockNotice.afterChange).not.toHaveBeenCalled()
    })

    it('DeliveryEventService Last call accept calls afterChange with LAST_CALL_ACCEPTED and the changeStatus result', async () => {
      const changedResult = { changed: true, fromStatus: EnumCourierStatus.LAST_CALL, changedAt }
      const mockNotice = { afterChange: jest.fn().mockResolvedValue(undefined) }
      const mockCourierRepo = {
        findByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'courier-lc-1',
          userId: 'user-lc-1',
          status: EnumCourierStatus.LAST_CALL,
        }),
        changeStatus: jest.fn().mockResolvedValue(changedResult),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      }
      const mockDeliveryRepo = {
        findByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'del-lc-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId: 'partner-1',
          courierId: 'courier-lc-1',
          matchedCourierId: 'courier-lc-1',
        }),
        findById: jest.fn().mockResolvedValue(null),
        findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
        updateIfMatches: jest.fn().mockResolvedValue(true),
      }

      const eventService = new DeliveryEventService(
        {} as any,
        {
          dispatchDeliveryStatusUpdated: jest.fn(),
          sendOfferEnded: jest.fn(),
        } as any,
        mockCourierRepo as any,
        mockDeliveryRepo as any,
        {
          create: jest.fn().mockResolvedValue({ id: 'evt-acc-1' }),
        } as any,
        { removeOfferExpiry: jest.fn() } as any,
        { registerTaskHandler: jest.fn() } as any,
        { sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined) } as any,
        {} as any,
        {} as any,
        { removeDelayedJobsWithIdPrefix: jest.fn() } as any,
        {
          instanceConfig: {
            getHandBackSeconds: jest.fn().mockResolvedValue(60),
          },
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { closeOpenForDelivery: jest.fn().mockResolvedValue(0) } as any,
        undefined,
        undefined,
        undefined,
        mockNotice as unknown as CourierStatusNoticeService
      )

      await eventService.processDeliveryEvent({
        deliveryId: 'del-lc-1',
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        source: 'OPENCOURIER',
        courierId: 'courier-lc-1',
        message: 'Courier courier-lc-1 accepted delivery del-lc-1',
      } as any)

      expect(mockCourierRepo.changeStatus).toHaveBeenCalledWith(
        'courier-lc-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED
      )
      expect(mockNotice.afterChange).toHaveBeenCalledWith(
        'courier-lc-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED,
        changedResult
      )
    })
  })

  describe('AST guard: every changeStatus caller in src/ with ADMIN or LAST_CALL_ACCEPTED calls afterChange (AC-6)', () => {
    const SRC_ROOT = path.resolve(__dirname, '../..')
    // CourierDomainService.changeStatus is the thin pass-through to courierRepository.changeStatus.
    const PASS_THROUGH_FILE = path.join('src', 'domains', 'courier', 'courier.domain.service.ts')

    type ChangeStatusSite = {
      file: string
      enclosingMethod: string
      causeText: string
      callsAfterChangeInBlock: boolean
      afterChangeCauses: string[]
    }

    function collectSourceFiles(dir: string): string[] {
      const files: string[] = []
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'client') continue
          files.push(...collectSourceFiles(full))
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
          files.push(full)
        }
      }
      return files
    }

    function findEnclosingBlock(node: ts.Node): ts.Node {
      let cur: ts.Node | undefined = node.parent
      while (cur) {
        if (ts.isBlock(cur)) return cur
        cur = cur.parent
      }
      return node.getSourceFile()
    }

    function findEnclosingMethodName(node: ts.Node): string {
      let cur: ts.Node | undefined = node.parent
      while (cur) {
        if ((ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur)) && cur.name) {
          return cur.name.getText()
        }
        cur = cur.parent
      }
      return '<top-level>'
    }

    function findAfterChangeCalls(block: ts.Node): string[] {
      const causes: string[] = []
      const walk = (n: ts.Node) => {
        if (ts.isCallExpression(n)) {
          const expr = n.expression
          if (
            (ts.isPropertyAccessExpression(expr) || ts.isPropertyAccessChain(expr)) &&
            expr.name.text === 'afterChange'
          ) {
            // afterChange(courierId, toStatus, cause, result) — cause is the 3rd argument (index 2).
            causes.push(n.arguments[2]?.getText() ?? '')
          }
        }
        ts.forEachChild(n, walk)
      }
      walk(block)
      return causes
    }

    function scanChangeStatusCallers(relativeFile: string, content: string): ChangeStatusSite[] {
      const source = ts.createSourceFile(relativeFile, content, ts.ScriptTarget.Latest, true)
      const sites: ChangeStatusSite[] = []

      const walk = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const expr = node.expression
          if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'changeStatus') {
            // changeStatus(id, status, cause, adminUserId?) — cause is the 3rd argument (index 2).
            const causeText = node.arguments[2]?.getText() ?? ''
            const block = findEnclosingBlock(node)
            const afterChangeCauses = findAfterChangeCalls(block)
            sites.push({
              file: relativeFile,
              enclosingMethod: findEnclosingMethodName(node),
              causeText,
              callsAfterChangeInBlock: afterChangeCauses.length > 0,
              afterChangeCauses,
            })
          }
        }
        ts.forEachChild(node, walk)
      }

      walk(source)
      return sites
    }

    const NOTICE_CAUSE_LITERALS = new Set([
      'EnumCourierStatusChangeCause.ADMIN',
      'EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED',
    ])

    const KNOWN_CALLERS = [
      {
        file: path.join('src', 'domains', 'delivery', 'delivery.domain.service.ts'),
        enclosingMethod: 'finishForRider',
        causeText: 'EnumCourierStatusChangeCause.ADMIN',
        callsAfterChangeInBlock: true,
      },
      // Spec 0069 (AC-4): a withdraw's 'also set this rider Offline' calls afterChange too.
      {
        file: path.join('src', 'domains', 'delivery', 'delivery.domain.service.ts'),
        enclosingMethod: 'setRiderOfflineByAdmin',
        causeText: 'EnumCourierStatusChangeCause.ADMIN',
        callsAfterChangeInBlock: true,
      },
      {
        file: path.join('src', 'rest-api', 'courier', 'courier', 'courier.courier.rest-api.controller.ts'),
        enclosingMethod: 'updateStatus',
        causeText: 'EnumCourierStatusChangeCause.RIDER',
        callsAfterChangeInBlock: false,
      },
      {
        file: path.join('src', 'services', 'courier-account', 'courier-account.service.ts'),
        enclosingMethod: 'reactivate',
        causeText: 'EnumCourierStatusChangeCause.ADMIN',
        callsAfterChangeInBlock: true,
      },
      {
        file: path.join('src', 'services', 'courier-account', 'courier-account.service.ts'),
        enclosingMethod: 'editByAdmin',
        causeText: 'EnumCourierStatusChangeCause.ADMIN',
        callsAfterChangeInBlock: true,
      },
      {
        // cutOff defaults to CUT_OFF and is called with DEACTIVATED; sessions and devices are already removed.
        file: path.join('src', 'services', 'courier-cut-off', 'courier-cut-off.service.ts'),
        enclosingMethod: 'cutOff',
        causeText: 'cause',
        callsAfterChangeInBlock: false,
      },
      {
        file: path.join('src', 'services', 'delivery-event', 'delivery-event.service.ts'),
        enclosingMethod: 'processDeliveryEvent',
        causeText: 'EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED',
        callsAfterChangeInBlock: true,
      },
    ]

    it('lists every changeStatus caller in src/ with its cause, and every ADMIN or LAST_CALL_ACCEPTED caller calls afterChange', () => {
      const repoRoot = path.resolve(SRC_ROOT, '..')
      const allFiles = collectSourceFiles(SRC_ROOT)
      const sites = allFiles
        .map((full) => ({ full, rel: path.relative(repoRoot, full) }))
        .filter(({ rel }) => rel !== PASS_THROUGH_FILE)
        .flatMap(({ full, rel }) => scanChangeStatusCallers(rel, fs.readFileSync(full, 'utf8')))
        .sort((a, b) => `${a.file}:${a.enclosingMethod}`.localeCompare(`${b.file}:${b.enclosingMethod}`))

      // Sanity check: the scan actually found the real callers.
      expect(sites.length).toBeGreaterThanOrEqual(6)

      // Exact caller ledger: any new changeStatus caller in src/ must be reviewed and added here.
      expect(
        sites.map(({ file, enclosingMethod, causeText, callsAfterChangeInBlock }) => ({
          file,
          enclosingMethod,
          causeText,
          callsAfterChangeInBlock,
        }))
      ).toEqual(
        [...KNOWN_CALLERS].sort((a, b) =>
          `${a.file}:${a.enclosingMethod}`.localeCompare(`${b.file}:${b.enclosingMethod}`)
        )
      )

      // Every ADMIN or LAST_CALL_ACCEPTED caller must call afterChange with the same cause.
      for (const site of sites) {
        if (NOTICE_CAUSE_LITERALS.has(site.causeText)) {
          expect(site.callsAfterChangeInBlock).toBe(true)
          expect(site.afterChangeCauses).toContain(site.causeText)
        }
      }
    })

    it('the AST guard catches a new ADMIN or LAST_CALL_ACCEPTED caller that forgets to call afterChange', () => {
      const missingNoticeSample = `
        class NewService {
          async setOffline(courierId: string, adminId: string) {
            await this.courierRepository.changeStatus(courierId, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, adminId)
          }
          async finishLastCall(courierId: string) {
            await this.courierRepository.changeStatus(courierId, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED)
          }
        }
      `
      const found = scanChangeStatusCallers('sample.ts', missingNoticeSample)
      expect(found).toHaveLength(2)
      expect(found.every((site) => NOTICE_CAUSE_LITERALS.has(site.causeText))).toBe(true)
      expect(found.every((site) => !site.callsAfterChangeInBlock)).toBe(true)
    })
  })
})
