// Spec 0066 (row 209): the position age limit as every automatic rider read uses it. A setting that cannot be read is
// read as off (0): an unreadable setting must never stop a rider being offered work (value 4), the same rule as the hand
// back window's. `config` is the instance config domain service, typed by the one method used.
export async function positionMaxAgeOrOff(config: { getPositionMaxAgeMinutes(): Promise<number> }): Promise<number> {
  try {
    return await config.getPositionMaxAgeMinutes()
  } catch {
    return 0
  }
}
