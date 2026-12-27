import { EnumDevicePlatform } from '@prisma/types'

// Spec 0117 (AC-3): what a phone says about itself at sign in. It arrives as `unknown`, TypeScript's word for "could be
// anything, look before you use it": a missing or wrong value becomes null, because a sign in never fails over this.
export interface SignedInPhone {
  platform?: unknown
  phoneModel?: unknown
}

// The size of the `phoneModel` column.
const PHONE_MODEL_MAX = 80

// Drops what is no text: control characters (Cc) and halves of a broken emoji (Cs), which the database would refuse.
export function storedPhoneModel(sent: unknown): string | null {
  if (typeof sent !== 'string') return null
  const text = sent.replace(/[\p{Cc}\p{Cs}]/gu, '').trim()
  // `Array.from` splits a text into whole characters, as the database counts them, so the cut never halves an emoji.
  return Array.from(text).slice(0, PHONE_MODEL_MAX).join('') || null
}

export function storedPlatform(sent: unknown): EnumDevicePlatform | null {
  return Object.values(EnumDevicePlatform).find((platform) => platform === sent) ?? null
}
