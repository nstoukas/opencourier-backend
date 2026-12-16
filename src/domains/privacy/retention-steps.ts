import { Logger } from '@nestjs/common'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0078: how the nightly erasing goes through many rows. A step handles one batch and answers how many rows it
// changed. Small batches keep each write short, so an order being saved at night never waits long for a lock.
export const RETENTION_BATCH_SIZE = 500

// Repeats `eraseBatch` until a batch changes nothing, and answers the total. Every batch must leave the rows it handled
// out of the next one (they are deleted, or no longer match), or this would never end.
export async function inBatches(eraseBatch: () => Promise<number>): Promise<number> {
  let total = 0
  let erased: number
  do {
    erased = await eraseBatch()
    total += erased
  } while (erased > 0)
  return total
}

export interface RetentionStep {
  // Shown in the log when the step fails: the kind of record, never whose.
  name: string
  erase: () => Promise<number>
}

// Runs each step whatever the one before it did (AC-12), and answers how many rows they erased together. When any
// failed, this throws at the end: the run is then recorded as failed, and the next one finds what is left.
export async function runRetentionSteps(steps: RetentionStep[], logger: Logger): Promise<number> {
  const failed: string[] = []
  let total = 0
  for (const step of steps) {
    try {
      const erased = await step.erase()
      total += erased
      if (erased > 0) logger.log(`Erased ${erased}: ${step.name}`)
    } catch (error) {
      failed.push(step.name)
      logger.error(`Could not erase ${step.name}: ${errorSummaryForLog(error)}`)
    }
  }
  if (failed.length > 0) throw new Error(`Not everything could be erased: ${failed.join(', ')}`)
  return total
}
