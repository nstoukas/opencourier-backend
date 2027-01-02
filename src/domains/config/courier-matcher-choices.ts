import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'

// Row 449: STATIC sends every delivery to one test rider written in the code, so in production nobody may choose it.
// A function and not a constant: NODE_ENV may come from .env, which is read after this file is loaded.
export function courierMatcherChoices(): EnumCourierMatcherType[] {
  const all = Object.values(EnumCourierMatcherType)
  return process.env.NODE_ENV === 'production' ? all.filter((type) => type !== EnumCourierMatcherType.STATIC) : all
}

// The matcher that works in place of a STATIC found in production: the co-op's default since 20 November 2026.
export const MATCHER_INSTEAD_OF_STATIC = EnumCourierMatcherType.FAIRNESS

// True for the one matcher this server must not run: STATIC, in production.
export function isRefusedCourierMatcher(type: unknown): boolean {
  return type === EnumCourierMatcherType.STATIC && !courierMatcherChoices().includes(EnumCourierMatcherType.STATIC)
}
