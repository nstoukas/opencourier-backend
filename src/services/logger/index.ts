import * as winston from 'winston'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const textFormat = winston.format.printf(({ level, message, label, timestamp, stack, context }: any) => {
  let log = `${timestamp} [${label}${context ? ':' + context : ''}] ${level}: ${message}`
  if (stack) {
    log += `\n${stack}`
  }
  return log
})

const filterOutNest = winston.format((info: any) => {
  if (
    info.context &&
    typeof info.context.includes === 'function' &&
    (info.context.includes('RouterExplorer') ||
      info.context.includes('InstanceLoader') ||
      info.context.includes('RoutesResolver'))
  ) {
    return false
  }
  return info
})

/**
 * The logger levels that are available are: error, warn, info, http, verbose, debug, silly.
 * But really info, warn and error are the only ones we need.
 *
 * Row 427: the log goes to the console only, in production too, never to an outside service. It can hold personal data.
 */
export function getLogger(label: string) {
  const consoleFormat = winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.colorize(),
    winston.format.label({ label }),
    winston.format.timestamp(),
    filterOutNest(),
    textFormat
  )

  return winston.createLogger({
    level: 'info', // Log pretty much everything everywhere, for now
    format: consoleFormat,
    transports: [new winston.transports.Console()],
  })
}
