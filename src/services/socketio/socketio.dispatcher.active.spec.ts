import { SocketIODispatcher } from './socketio.dispatcher'
import { SocketIOService } from './socketio.service'
import { AdminSocketGateway } from './admin-socket.gateway'
import { SocketWithAuth } from './types/socket-with-auth.type'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'
import {
  NotificationEventType,
  DispatchStopNoticeMessage,
  JobEditedMessage,
  OfferEndedMessage,
  courierNotificationChannel,
} from 'src/shared-types/index'

describe('SocketIODispatcher (Spec 0013 / Spec 0034 review fix / Row 139)', () => {
  let dispatcher: SocketIODispatcher
  let socketIOService: SocketIOService
  let adminSocketGateway: AdminSocketGateway
  let loggerErrorSpy: jest.SpyInstance

  beforeEach(() => {
    socketIOService = new SocketIOService()
    adminSocketGateway = new AdminSocketGateway()
    dispatcher = new SocketIODispatcher(socketIOService, adminSocketGateway)
    loggerErrorSpy = jest.spyOn((dispatcher as any).logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('disconnectUser calls both socketIOService.disconnectUser and adminSocketGateway.disconnectUser', () => {
    const socketIOSpy = jest.spyOn(socketIOService, 'disconnectUser').mockReturnValue(1)
    const adminGatewaySpy = jest.spyOn(adminSocketGateway, 'disconnectUser').mockReturnValue(1)

    dispatcher.disconnectUser('user-123')

    expect(socketIOSpy).toHaveBeenCalledWith('user-123')
    expect(adminGatewaySpy).toHaveBeenCalledWith('user-123')
  })

  test('publishMessage error logs summary and stack frames only, never Error object', async () => {
    const error = new Error('SocketIO channel emit failed')
    jest.spyOn(socketIOService, 'publishMessage').mockImplementation(() => {
      throw error
    })

    await (dispatcher as any).publishMessage('chat:user-1', 'chat-message', { text: 'hello' })

    expect(loggerErrorSpy).toHaveBeenCalledTimes(1)
    const [msg, stack] = loggerErrorSpy.mock.calls[0]!

    expect(msg).toBe(
      `There was a problem trying to publish a message to socketio channel chat:user-1: ${errorSummaryForLog(error)}`
    )
    expect(msg).toContain('Error: SocketIO channel emit failed')

    expect(stack).toBe(describeErrorForLog(error).stack)
    expect(stack).not.toBeInstanceOf(Error)
    expect(typeof stack).toBe('string')
    const lines = stack.split('\n')
    expect(lines.length).toBeGreaterThan(0)
    lines.forEach((l: string) => expect(l).toMatch(/^\s+at\s/))
  })

  test('sendJobEdited emits JOB_EDITED on courierNotificationChannel and logs delivery id only (Row 164)', async () => {
    const loggerLogSpy = jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => {})
    const publishSpy = jest.spyOn(dispatcher as any, 'publishMessage').mockResolvedValue(undefined)

    const message: JobEditedMessage = {
      deliveryId: 'del-164',
      restaurantName: 'Secret Business Name',
      changed: ['NOTES', 'TIMES'],
      editedAt: '2026-11-25T14:00:00.000Z',
    }

    await dispatcher.sendJobEdited('courier-user-1', message)

    expect(publishSpy).toHaveBeenCalledWith(
      courierNotificationChannel('courier-user-1'),
      NotificationEventType.JOB_EDITED,
      message
    )

    expect(loggerLogSpy).toHaveBeenCalledWith('emitting JOB_EDITED for delivery del-164')
    const logged = loggerLogSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('del-164')
    expect(logged).not.toContain('Secret Business Name')
  })

  test('sendDispatchStopNotice publishes DISPATCH_STOP_CHANGED on COURIER:<userId> and logs stop id and kind only (Row 207)', async () => {
    const loggerLogSpy = jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => {})
    const socketPublishSpy = jest.spyOn(socketIOService, 'publishMessage').mockImplementation(() => {})

    const stoppedMsg: DispatchStopNoticeMessage = {
      kind: 'STOPPED',
      stopId: 'stop-sio-207',
      message: 'Dispatch is stopped until 17:00 (heat).',
      messageCode: 'DISPATCH_STOPPED_RIDER',
      messageParams: { reason: 'HEAT', until: '2026-07-15T14:00:00.000Z' },
      sentAt: '2026-07-15T09:00:00.000Z',
    }
    const restartedMsg: DispatchStopNoticeMessage = {
      kind: 'RESTARTED',
      stopId: 'stop-sio-207',
      message: null,
      messageCode: null,
      messageParams: {},
      sentAt: '2026-07-15T14:00:00.000Z',
    }

    await dispatcher.sendDispatchStopNotice('rider-user-sio-1', stoppedMsg)
    await dispatcher.sendDispatchStopNotice('rider-user-sio-1', restartedMsg)

    expect(NotificationEventType.DISPATCH_STOP_CHANGED).toBe('DISPATCH_STOP_CHANGED')
    expect(socketPublishSpy).toHaveBeenNthCalledWith(
      1,
      courierNotificationChannel('rider-user-sio-1'),
      NotificationEventType.DISPATCH_STOP_CHANGED,
      stoppedMsg
    )
    expect(socketPublishSpy).toHaveBeenNthCalledWith(
      2,
      'COURIER:rider-user-sio-1',
      NotificationEventType.DISPATCH_STOP_CHANGED,
      restartedMsg
    )

    // Logged by stop id and kind only — never the rider's user id or sentence text
    const logged = loggerLogSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('stop-sio-207')
    expect(logged).toContain('STOPPED')
    expect(logged).toContain('RESTARTED')
    expect(logged).not.toContain('rider-user-sio-1')
    expect(logged).not.toContain('Dispatch is stopped')
  })

  test('sendDispatchStopNotice does not throw when socketIOService.publishMessage fails (Row 207)', async () => {
    jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => {})
    jest.spyOn(socketIOService, 'publishMessage').mockImplementationOnce(() => {
      throw new Error('socket down')
    })

    await expect(
      dispatcher.sendDispatchStopNotice('rider-user-sio-err', {
        kind: 'STOPPED',
        stopId: 'stop-sio-err',
        message: 'Dispatch is stopped until the co-op restarts it (storm).',
        messageCode: 'DISPATCH_STOPPED_RIDER_OPEN',
        messageParams: { reason: 'STORM' },
        sentAt: '2026-07-15T09:00:00.000Z',
      })
    ).resolves.toBeUndefined()
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1)
  })

  test('sendOfferEnded publishes OFFER_ENDED on COURIER:<userId> and swallows publish errors (Row 439)', async () => {
    const loggerLogSpy = jest.spyOn((dispatcher as any).logger, 'log').mockImplementation(() => {})
    const socketPublishSpy = jest.spyOn(socketIOService, 'publishMessage').mockImplementation(() => {})

    const msg: OfferEndedMessage = {
      deliveryId: 'del-ended-439',
      reason: 'EXPIRED',
      offeredAt: '2027-01-01T00:00:00.000Z',
    }

    await dispatcher.sendOfferEnded('rider-user-439', msg)

    expect(socketPublishSpy).toHaveBeenCalledTimes(1)
    expect(socketPublishSpy).toHaveBeenCalledWith(
      'COURIER:rider-user-439',
      NotificationEventType.OFFER_ENDED,
      msg
    )
    const logged = loggerLogSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('del-ended-439')
    expect(logged).toContain('COURIER:rider-user-439')

    socketPublishSpy.mockImplementationOnce(() => {
      throw new Error('socket down')
    })
    await expect(dispatcher.sendOfferEnded('rider-user-439', msg)).resolves.toBeUndefined()
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1)
  })
})

describe('AdminSocketGateway.disconnectUser (Spec 0013 / Spec 0034 review fix)', () => {
  let gateway: AdminSocketGateway

  beforeEach(() => {
    gateway = new AdminSocketGateway()
  })

  test('disconnects only that user sockets on the admins namespace and leaves other users sockets connected', () => {
    const targetSocket1 = {
      id: 'sock-1',
      userId: 'user-admin-1',
      disconnect: jest.fn(),
    } as unknown as SocketWithAuth

    const targetSocket2 = {
      id: 'sock-2',
      userId: 'user-admin-1',
      disconnect: jest.fn(),
    } as unknown as SocketWithAuth

    const otherUserSocket = {
      id: 'sock-3',
      userId: 'user-admin-2',
      disconnect: jest.fn(),
    } as unknown as SocketWithAuth

    const socketsMap = new Map<string, SocketWithAuth>([
      ['sock-1', targetSocket1],
      ['sock-2', targetSocket2],
      ['sock-3', otherUserSocket],
    ])

    // Mock the private namespace on gateway
    ;(gateway as any).namespace = {
      sockets: socketsMap,
    }

    const closed = gateway.disconnectUser('user-admin-1')

    expect(closed).toBe(2)
    expect(targetSocket1.disconnect).toHaveBeenCalledWith(true)
    expect(targetSocket2.disconnect).toHaveBeenCalledWith(true)
    expect(otherUserSocket.disconnect).not.toHaveBeenCalled()
  })

  test('returns 0 when namespace is not initialized', () => {
    ;(gateway as any).namespace = undefined
    expect(gateway.disconnectUser('user-1')).toBe(0)
  })
})
