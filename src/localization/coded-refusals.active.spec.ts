import { ArgumentsHost, ConflictException, HttpException } from '@nestjs/common'
import { EnumCourierStatusChangeCause } from '@prisma/types'
import * as complaint from 'src/domains/complaint/complaint-rules'
import { DISPATCH_STOP_SENTENCES } from 'src/domains/dispatch-stop/dispatch-stop-time'
import {
  NO_EFFECT_CODE,
  NO_EFFECT_SENTENCE,
  RIDER_CAUSE_WORDS,
  riderOfflineCoded,
} from 'src/domains/shift/shift-offline'
import {
  ApiException,
  BadRequestException,
  CantUpdateDeliveryStatusError,
  DeliveryCantBeAcceptedException,
  DispatchStoppedError,
  ErrorCode,
  ORDER_CHANGED_WHILE_OFFERING_MESSAGE,
  ORDER_HAS_RIDER_MESSAGE,
  SosClosedException,
} from 'src/errors'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from './el'
import { en } from './en'
import { codeForSentence } from './error-sentences'
import { translate } from './translate'

// Row 387: the server's answers reach Greek screens in Greek.

const GREEK = /[Α-Ωα-ωά-ώ]/
const placeholders = (text: string) => [...text.matchAll(/\{\{\s*(\w+)/g)].map((match) => match[1])
const english: Record<string, string> = en.server.error
const greek: Record<string, string> = el.server.error

// What the real filter answers for a thrown refusal.
function answer(refusal: ApiException | HttpException) {
  const json = jest.fn()
  const status = jest.fn().mockReturnValue({ json })
  const host = { getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ status }) }) }
  new HttpExceptionFilter().catch(refusal, host as unknown as ArgumentsHost)
  return { status: status.mock.calls[0][0], body: json.mock.calls[0][0] }
}

type Thrown = (sentence: string) => ApiException | HttpException
// The classes the services throw each group with.
const handOffer: Thrown = (sentence) => new CantUpdateDeliveryStatusError(sentence)
const complaintConflict: Thrown = (sentence) => new ConflictException(sentence)
const stop: Thrown = (sentence) => new BadRequestException(sentence)

const PAIRS: [code: string, sentence: string, thrown: Thrown][] = [
  ['ORDER_HAS_RIDER', ORDER_HAS_RIDER_MESSAGE, handOffer],
  ['ORDER_CHANGED_WHILE_OFFERING', ORDER_CHANGED_WHILE_OFFERING_MESSAGE, handOffer],
  ['COMPLAINT_NO_RIDER', complaint.COMPLAINT_NO_RIDER, complaintConflict],
  ['COMPLAINT_ALREADY_OPEN', complaint.COMPLAINT_ALREADY_OPEN, complaintConflict],
  ['COMPLAINT_ORDER_NOT_ENDED', complaint.COMPLAINT_ORDER_NOT_ENDED, complaintConflict],
  ['COMPLAINT_RIDER_NOT_ON_ORDER', complaint.COMPLAINT_RIDER_NOT_ON_ORDER, complaintConflict],
  ['COMPLAINT_AWAITING_REPLY', complaint.COMPLAINT_AWAITING_REPLY, complaintConflict],
  ['COMPLAINT_CLOSED', complaint.COMPLAINT_CLOSED, complaintConflict],
  ['COMPLAINT_ALREADY_REPLIED', complaint.COMPLAINT_ALREADY_REPLIED, complaintConflict],
  ['COMPLAINT_NOT_AWAITING_REPLY', complaint.COMPLAINT_NOT_AWAITING_REPLY, complaintConflict],
  ['COMPLAINT_RIDER_CAN_REPLY', complaint.COMPLAINT_RIDER_CAN_REPLY, complaintConflict],
  ['DISPATCH_STOP_START_PAST', DISPATCH_STOP_SENTENCES.startPast, stop],
  ['DISPATCH_STOP_NEEDS_END', DISPATCH_STOP_SENTENCES.needsEnd, stop],
  ['DISPATCH_STOP_END_NOT_AFTER_START', DISPATCH_STOP_SENTENCES.endNotAfterStart, stop],
  ['DISPATCH_STOP_OVERLAP', DISPATCH_STOP_SENTENCES.overlap, complaintConflict],
  ['DISPATCH_STOP_ALREADY_ON', DISPATCH_STOP_SENTENCES.alreadyOn, complaintConflict],
  ['DISPATCH_STOP_ALREADY_ENDED', DISPATCH_STOP_SENTENCES.alreadyEnded, complaintConflict],
  ['DISPATCH_STOP_START_NO_SUCH_TIME', DISPATCH_STOP_SENTENCES.startNoSuchTime, stop],
  ['DISPATCH_STOP_END_NO_SUCH_TIME', DISPATCH_STOP_SENTENCES.endNoSuchTime, stop],
]

describe('row 387: each new code, its sentence and its words', () => {
  test.each(PAIRS)('%s', (code, sentence, thrown) => {
    expect(codeForSentence(sentence)).toBe(code)
    // English screens read what they read before.
    expect(english[code]).toBe(sentence)
    expect(greek[code]).toMatch(GREEK)
    expect(greek[code]).not.toBe(sentence)
    expect(placeholders(greek[code]!).filter((name) => !placeholders(sentence).includes(name))).toEqual([])
    const refusal = thrown(sentence)
    expect(answer(refusal)).toMatchObject({ status: refusal.getStatus(), body: { code, message: sentence } })
  })

  test('the two hand offer refusals stay 409 and name no delivery', () => {
    for (const sentence of [ORDER_HAS_RIDER_MESSAGE, ORDER_CHANGED_WHILE_OFFERING_MESSAGE]) {
      expect(new CantUpdateDeliveryStatusError(sentence).getStatus()).toBe(409)
      expect(sentence).not.toMatch(/\$\{|Delivery [\w-]*\d/)
    }
  })
})

describe('row 387: words for three codes the server already sent', () => {
  test.each(['SOS_CLOSED', 'CANT_UPDATE_DELIVERY_STATUS', 'DELIVERY_CANT_BE_ACCEPTED'])('%s', (code) => {
    expect(english[code]).toBeTruthy()
    expect(greek[code]).toMatch(GREEK)
  })

  test('SOS_CLOSED reads in English exactly as the server throws it', () => {
    expect(english.SOS_CLOSED).toBe(new SosClosedException().message)
    expect(answer(new SosClosedException())).toMatchObject({ status: 409, body: { code: 'SOS_CLOSED' } })
  })

  // The rider app counts this 409 on "dispatched" as already sent (jobStepOutbox.ts), so the code must not change.
  test('every other refusal of this class keeps CANT_UPDATE_DELIVERY_STATUS on the wire', () => {
    const refused = new CantUpdateDeliveryStatusError(
      'Delivery d-1 can not be marked as dispatched. On status PICKED_UP'
    )
    expect(answer(refused)).toMatchObject({ status: 409, body: { code: 'CANT_UPDATE_DELIVERY_STATUS' } })
    expect(answer(new DeliveryCantBeAcceptedException('d-1')).body.code).toBe('DELIVERY_CANT_BE_ACCEPTED')
  })

  test('a dispatch stop refusal of a hand offer keeps its own code', () => {
    const stopped = new DispatchStoppedError({ code: 'DISPATCH_STOPPED_UNTIL', params: {}, message: 'Stopped.' })
    expect(answer(stopped).body.code).toBe('DISPATCH_STOPPED_UNTIL')
  })

  test.each([ErrorCode.FORBIDDEN, ErrorCode.UNAUTHORIZED])('%s is never replaced, the apps sign out on it', (code) => {
    const status = code === ErrorCode.UNAUTHORIZED ? 401 : 403
    expect(answer(new ApiException(code, ORDER_HAS_RIDER_MESSAGE, status)).body.code).toBe(code)
  })
})

describe('row 387: the Offline record as codes and values', () => {
  const causes = Object.values(EnumCourierStatusChangeCause)
  const causeWords = (language: typeof en | typeof el): Record<string, string> => language.server.enum.riderOfflineCause
  const facts = (cause: EnumCourierStatusChangeCause | null) => ({
    offlineAt: new Date('2026-11-20T19:10:00.000Z'),
    cause,
    shiftStartsAt: new Date('2026-11-20T18:00:00.000Z'),
    startTime: '20:00',
    endTime: '24:00',
  })

  test('every cause has words in both languages, the English the same as the sentence says', () => {
    expect(Object.keys(causeWords(en)).sort()).toEqual([...causes].sort())
    expect(Object.keys(causeWords(el)).sort()).toEqual([...causes].sort())
    expect(causeWords(en)).toEqual(RIDER_CAUSE_WORDS)
    for (const cause of causes) expect(causeWords(el)[cause]).toMatch(GREEK)
  })

  test.each([...causes, null])('cause %s reads fully in Greek and in English', (cause) => {
    const { messageCode, messageParams } = riderOfflineCoded(facts(cause))
    const greekText = translate('el', `server.notice.${messageCode}`, messageParams)
    const englishText = translate('en', `server.notice.${messageCode}`, messageParams)

    for (const text of [greekText, englishText]) {
      expect(text).toContain('21:10')
      expect(text).toContain('20:00')
      expect(text).toContain('24:00')
      expect(text).not.toMatch(/\{\{|\$t|server\.|[A-Z]{2,}_/)
    }
    // No English word and no code is left in the Greek.
    expect(greekText).not.toMatch(/[A-Za-z]{2,}/)
    if (cause) {
      expect(greekText).toContain(causeWords(el)[cause])
      expect(englishText).toContain(RIDER_CAUSE_WORDS[cause])
    } else {
      expect(englishText.endsWith('24:00.')).toBe(true)
    }
  })

  test('the line under each record has its own code, in the same English', () => {
    expect(translate('en', `server.notice.${NO_EFFECT_CODE}`)).toBe(NO_EFFECT_SENTENCE)
    expect(translate('el', `server.notice.${NO_EFFECT_CODE}`)).toMatch(GREEK)
  })
})
