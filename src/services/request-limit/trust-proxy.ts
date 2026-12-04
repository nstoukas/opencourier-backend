import express from 'express'

// Spec 0065 (row 206): which hops' X-Forwarded-For the backend believes, from TRUST_PROXY, in the form Express's
// `trust proxy` takes. Empty or unset means `loopback` (request-web and the backend on one machine). A whole number is a
// count of hops. `true` is refused: it would believe any caller's made up address. Anything else is a comma list that
// Express checks (an invalid one stops the server at start).

export const trustProxySetting = (raw: string | undefined): string | number => {
  const value = (raw ?? '').trim()
  if (value === '') return 'loopback'
  if (/^\d+$/.test(value)) return Number(value)
  if (value.toLowerCase() === 'true') {
    throw new Error('TRUST_PROXY=true would believe every caller\'s X-Forwarded-For; list the trusted hops instead')
  }
  // Express reads the list only when it is set; setting it on a throwaway app here makes a bad value fail before the
  // server connects to anything, so it stops at once instead of running without answering (row 206 review).
  express().set('trust proxy', value)
  return value
}
