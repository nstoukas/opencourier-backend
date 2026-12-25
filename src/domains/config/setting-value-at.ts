// Spec 0109: one saved change of a setting, as much of it as reading an old value needs.
export type SettingChangeSince = { oldValue: unknown; createdAt: Date }

// Spec 0109 (AC-4): what a setting was at a past moment. The first change after that moment knows the value it
// replaced; with no change since, the setting still is what it was then. `changes` are oldest first.
export function settingValueAt(current: unknown, changes: SettingChangeSince[], at: Date): unknown {
  const firstAfter = changes.find((change) => change.createdAt.getTime() > at.getTime())
  return firstAfter ? firstAfter.oldValue : current
}
