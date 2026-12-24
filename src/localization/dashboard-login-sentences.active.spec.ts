import {
  DASHBOARD_LOGIN_SENTENCES,
  LOGIN_CLOSED_MESSAGE,
  RESTAURANT_EMAIL_ADMIN_ONLY_MESSAGE,
} from 'src/domains/user/dashboard-login'
import { el } from './el'
import { en } from './en'
import { codeForSentence } from './error-sentences'

// Spec 0108: every refusal of this row is coded and reads in English and in Greek.
describe('the dashboard login refusals', () => {
  const sentences = [
    ...Object.values(DASHBOARD_LOGIN_SENTENCES),
    LOGIN_CLOSED_MESSAGE,
    RESTAURANT_EMAIL_ADMIN_ONLY_MESSAGE,
  ]

  test.each(sentences)('"%s" has a code with words in both languages', (sentence) => {
    const code = codeForSentence(sentence) as keyof typeof en.server.error

    expect(en.server.error[code]).toBe(sentence)
    expect((el.server.error as Record<string, string>)[code]).toMatch(/[Ͱ-Ͽ]/)
  })

  test('each sentence has a code of its own', () => {
    expect(new Set(sentences.map(codeForSentence)).size).toBe(sentences.length)
  })
})
