import { Logger } from '@nestjs/common'
import { Command, Redis } from 'ioredis'
import { REDIS_REQUEST_WAIT_MS } from '../../constants'

// Spec 0061. ioredis's own words for a command that waited longer than `commandTimeout`. The breaker
// fails a command with the very same error, so a caller cannot tell the two apart and needs no new case.
export const REDIS_COMMAND_TIMED_OUT = 'Command timed out'

// The parts of an ioredis client the breaker reads: its connection status and the events it raises.
type WatchedClient = Pick<Redis, 'status' | 'on'>

// agy's review of row 195 (bug 1): a little shorter than the command bound. Both timers start when a command is sent,
// the command's first, so with equal times the command gave up while the status was still `ready` (the breaker ignores
// that) and only then was the silent connection dropped; the next command waited its 2 s again. Dropping the connection
// first means the command gives up on a connection that is no longer `ready`, which opens the breaker.
export const REDIS_SOCKET_SILENCE_MS = REDIS_REQUEST_WAIT_MS - 100

// Spec 0061 (AC-2): knows whether Redis is unreachable, so a command can fail at once instead of waiting out
// its bound. Open while the connection is not `ready` and either a command already timed out since it left
// `ready`, or it has not been `ready` for longer than REDIS_REQUEST_WAIT_MS. Closed as soon as the
// connection is `ready` again. So a blip shorter than the bound never opens it: the commands sent
// meanwhile wait in ioredis's offline queue and land when it reconnects.
export class RedisBreaker {
  private readonly logger = new Logger(RedisBreaker.name)
  // When the connection left `ready`, in ms; undefined while it is `ready`.
  private notReadySince: number | undefined
  // A command timed out while the connection was not `ready`: Redis is down, no need to wait out the rest.
  private timedOutWhileNotReady = false
  // Only so the open and the close are each logged once, not on every command.
  private reportedOpen = false

  constructor(
    private readonly client: WatchedClient,
    private readonly name: string,
    private readonly now: () => number = Date.now
  ) {
    if (client.status !== 'ready') this.notReadySince = now()
    // 'close' fires when the connection drops, 'end' when ioredis stops reconnecting.
    client.on('close', () => this.markNotReady())
    client.on('end', () => this.markNotReady())
    client.on('ready', () => this.close())
  }

  // `commandName`: the command about to be sent, so ioredis's own handshake can pass while the breaker is open.
  isOpen(commandName?: string): boolean {
    if (this.client.status === 'ready') {
      this.close()
      return false
    }
    // `connect`: Redis answered and ioredis is running its handshake (its ready check sends INFO through this
    // very client). Refusing that would keep the connection from ever reaching `ready`, so the breaker would
    // never close (seen live on dev: the clients reconnected in a loop after Redis came back). Only the handshake
    // commands pass, by ioredis's own list (agy's review, bug 2: on a stalled handshake every other command used to
    // pass too, and each waited its 2 s); the app's commands follow the rules below.
    if (
      this.client.status === 'connect' &&
      commandName !== undefined &&
      Command.checkFlag('HANDSHAKE_COMMANDS', commandName)
    ) {
      return false
    }
    // The status changed before its event arrived (ioredis raises events on the next tick).
    this.markNotReady()
    const notReadyFor = this.now() - (this.notReadySince ?? this.now())
    const open = this.timedOutWhileNotReady || notReadyFor > REDIS_REQUEST_WAIT_MS
    if (open && !this.reportedOpen) {
      this.reportedOpen = true
      this.logger.warn(`Redis (${this.name}) is unreachable: its commands fail at once until it is back`)
    }
    return open
  }

  // A command gave up. Counted only while the connection is not `ready`: a slow answer from a Redis that is
  // up must not stop every later command (and nothing would close the breaker, since no new `ready` comes).
  noteTimeout(): void {
    if (this.client.status !== 'ready') this.timedOutWhileNotReady = true
  }

  private markNotReady(): void {
    this.notReadySince ??= this.now()
  }

  private close(): void {
    this.notReadySince = undefined
    this.timedOutWhileNotReady = false
    if (this.reportedOpen) {
      this.reportedOpen = false
      this.logger.log(`Redis (${this.name}) is reachable again`)
    }
  }
}

// Spec 0061 (AC-2): bounds every command this client sends. ioredis reads `commandTimeout` each time it
// sends a command, and arms it before a command waits in its offline queue, so a command queued while Redis
// is down gives up too. Then every command passes the breaker first: while it is open, the command is
// failed at once with the timeout's own error. Returns the breaker, for the tests.
// A command that gave up is not taken back: ioredis still sends it once Redis returns (spec 0061, Consequences).
export function boundRedisCommands(client: Redis, name: string, now: () => number = Date.now): RedisBreaker {
  client.options.commandTimeout = REDIS_REQUEST_WAIT_MS
  // Review of row 195 (minor 1): a Redis that hangs with the connection still open keeps the status `ready`, so the
  // breaker would never open. With a socket timeout, a connection that sends nothing back for the bound after a command
  // is dropped; its status leaves `ready` and the breaker opens. ioredis arms it only while a reply is awaited, so an
  // idle connection is never dropped.
  client.options.socketTimeout = REDIS_SOCKET_SILENCE_MS
  const breaker = new RedisBreaker(client, name, now)
  // `bind` keeps `this` pointing at the client when the original method runs from inside the wrapper.
  const send = client.sendCommand.bind(client)
  // `Parameters<Redis['sendCommand']>[1]`: the type of the original method's second argument, so the wrapper takes
  // exactly what ioredis passes it.
  client.sendCommand = (command: Command, stream?: Parameters<Redis['sendCommand']>[1]) => {
    if (breaker.isOpen(command.name)) {
      command.reject(new Error(REDIS_COMMAND_TIMED_OUT))
      return command.promise
    }
    const sent = send(command, stream)
    // A second listener on the command's own promise, only to tell the breaker: the caller still gets the error.
    command.promise.catch((error: unknown) => {
      if (error instanceof Error && error.message === REDIS_COMMAND_TIMED_OUT) breaker.noteTimeout()
    })
    return sent
  }
  return breaker
}
