import { errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0066 (row 209): the position age limit as every automatic rider read uses it. A setting that cannot be read is
// read as off (0): an unreadable setting must never stop a rider being offered work (value 4), the same rule as the hand
// back window's. `config` is the instance config domain service, typed by the one method used.
export async function positionMaxAgeOrOff(
  config: { getPositionMaxAgeMinutes(): Promise<number> },
  logger?: { warn(message: string): void }
): Promise<number> {
  try {
    return await config.getPositionMaxAgeMinutes()
  } catch (error) {
    // Read as off, but said (row 209 review): with the setting on, the check would otherwise stop silently.
    logger?.warn(`Could not read positionMaxAgeMinutes, matching without the position age check: ${errorSummaryForLog(error)}`)
    return 0
  }
}
