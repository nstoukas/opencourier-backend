import { Logger } from '@nestjs/common'
import {
  DEFAULT_CHAT_QUICK_REPLIES_COURIER,
  DEFAULT_CHAT_QUICK_REPLIES_DISPATCH,
  DEFAULT_CHAT_RETENTION_DAYS,
  CHAT_RETENTION_DAYS_MIN,
  CHAT_RETENTION_DAYS_MAX,
} from 'src/constants'
import { ConfigKey } from 'src/shared-types'
import { ConfigEntity } from './entities/config.entity'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { checkChatQuickReplies, storedChatQuickReplies, chatPresetText } from './chat-quick-replies'
import {
  InstanceConfigDomainService,
  NUMERIC_SETTING_RULES,
} from './instance-config.domain.service'

describe('chat-quick-replies and chat config settings (spec 0034, AC-13, AC-18)', () => {
  describe('checkChatQuickReplies', () => {
    test('refuses by name when value is not a list (SETTING_PRESETS_NOT_LIST)', () => {
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', 'not-a-list')).toEqual({
        refusal: {
          code: 'SETTING_PRESETS_NOT_LIST',
          params: { setting: 'chatQuickRepliesDispatch' },
          message: 'chatQuickRepliesDispatch must be a list of presets',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', null)).toEqual({
        refusal: {
          code: 'SETTING_PRESETS_NOT_LIST',
          params: { setting: 'chatQuickRepliesCourier' },
          message: 'chatQuickRepliesCourier must be a list of presets',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', { 0: 'a' })).toEqual({
        refusal: {
          code: 'SETTING_PRESETS_NOT_LIST',
          params: { setting: 'chatQuickRepliesCourier' },
          message: 'chatQuickRepliesCourier must be a list of presets',
        },
      })
    })

    test('refuses by name when list contains non-text entries (SETTING_PRESET_SHAPE)', () => {
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [123])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_SHAPE',
          params: { setting: 'chatQuickRepliesDispatch' },
          message: 'chatQuickRepliesDispatch must be a list of presets, each a text or { el, en }',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', ['ok', false])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_SHAPE',
          params: { setting: 'chatQuickRepliesCourier' },
          message: 'chatQuickRepliesCourier must be a list of presets, each a text or { el, en }',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [{ el: 42, en: 'hi' }])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_SHAPE',
          params: { setting: 'chatQuickRepliesDispatch' },
          message: 'chatQuickRepliesDispatch must be a list of presets, each a text or { el, en }',
        },
      })
    })

    test('refuses by name more than 8 entries (SETTING_PRESETS_TOO_MANY)', () => {
      const nineEntries = ['1', '2', '3', '4', '5', '6', '7', '8', '9']
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', nineEntries)).toEqual({
        refusal: {
          code: 'SETTING_PRESETS_TOO_MANY',
          params: { setting: 'chatQuickRepliesDispatch', max: 8 },
          message: 'chatQuickRepliesDispatch can have at most 8 presets',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', nineEntries)).toEqual({
        refusal: {
          code: 'SETTING_PRESETS_TOO_MANY',
          params: { setting: 'chatQuickRepliesCourier', max: 8 },
          message: 'chatQuickRepliesCourier can have at most 8 presets',
        },
      })
    })

    test('refuses by name an empty or blank entry (SETTING_PRESET_EMPTY)', () => {
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [''])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_EMPTY',
          params: { setting: 'chatQuickRepliesDispatch' },
          message: 'chatQuickRepliesDispatch cannot have an empty preset',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', ['   ', 'Valid'])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_EMPTY',
          params: { setting: 'chatQuickRepliesCourier' },
          message: 'chatQuickRepliesCourier cannot have an empty preset',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', ['\t\n'])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_EMPTY',
          params: { setting: 'chatQuickRepliesCourier' },
          message: 'chatQuickRepliesCourier cannot have an empty preset',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [{ el: '  ', en: '' }])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_EMPTY',
          params: { setting: 'chatQuickRepliesDispatch' },
          message: 'chatQuickRepliesDispatch cannot have an empty preset',
        },
      })
    })

    test('refuses by name an entry over 100 characters (SETTING_PRESET_TOO_LONG)', () => {
      const longEntry = 'a'.repeat(101)
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [longEntry])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_TOO_LONG',
          params: { setting: 'chatQuickRepliesDispatch', max: 100 },
          message: 'chatQuickRepliesDispatch: each preset can be at most 100 characters',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesCourier', ['Short', longEntry])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_TOO_LONG',
          params: { setting: 'chatQuickRepliesCourier', max: 100 },
          message: 'chatQuickRepliesCourier: each preset can be at most 100 characters',
        },
      })
      expect(checkChatQuickReplies('chatQuickRepliesDispatch', [{ el: 'ok', en: longEntry }])).toEqual({
        refusal: {
          code: 'SETTING_PRESET_TOO_LONG',
          params: { setting: 'chatQuickRepliesDispatch', max: 100 },
          message: 'chatQuickRepliesDispatch: each preset can be at most 100 characters',
        },
      })
    })

    test('trims entries and accepts valid list up to 8 entries', () => {
      const input = ['  Περίμενε 5 λεπτά ακόμα  ', ' Άφησέ το στην πόρτα ']
      const result = checkChatQuickReplies('chatQuickRepliesDispatch', input)
      expect(result).toEqual({
        replies: [
          { el: 'Περίμενε 5 λεπτά ακόμα', en: '' },
          { el: 'Άφησέ το στην πόρτα', en: '' },
        ],
      })
    })

    test('accepts pair entries with el and en', () => {
      const input = [{ el: '  Περίμενε 5 λεπτά  ', en: '  Wait 5 minutes  ' }]
      const result = checkChatQuickReplies('chatQuickRepliesDispatch', input)
      expect(result).toEqual({
        replies: [{ el: 'Περίμενε 5 λεπτά', en: 'Wait 5 minutes' }],
      })
    })

    test('accepts an empty list (clearing all presets is valid)', () => {
      expect(checkChatQuickReplies('chatQuickRepliesCourier', [])).toEqual({
        replies: [],
      })
    })
  })

  describe('storedChatQuickReplies', () => {
    test('returns null for an invalid stored value', () => {
      expect(storedChatQuickReplies('invalid')).toBeNull()
      expect(storedChatQuickReplies(['', 'good'])).toBeNull()
      expect(storedChatQuickReplies(['a'.repeat(101)])).toBeNull()
    })

    test('returns trimmed strings for valid stored list', () => {
      expect(storedChatQuickReplies(['  reply 1  '])).toEqual([{ el: 'reply 1', en: '' }])
      expect(storedChatQuickReplies([{ el: '  γεια  ', en: '  hello  ' }])).toEqual([{ el: 'γεια', en: 'hello' }])
    })

    test('chatPresetText returns reader language with fallback', () => {
      expect(chatPresetText({ el: 'γεια', en: 'hello' }, 'el')).toBe('γεια')
      expect(chatPresetText({ el: 'γεια', en: 'hello' }, 'en')).toBe('hello')
      expect(chatPresetText({ el: 'γεια', en: '' }, 'en')).toBe('γεια')
      expect(chatPresetText({ el: '', en: 'hello' }, 'el')).toBe('hello')
    })
  })

  describe('chatRetentionDays in NUMERIC_SETTING_RULES', () => {
    test('chatRetentionDays has min 7, max 365, mustBeInteger true, and zero refused', () => {
      const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'chatRetentionDays')
      expect(rule).toBeDefined()
      expect(rule?.min).toBe(CHAT_RETENTION_DAYS_MIN)
      expect(rule?.min).toBe(7)
      expect(rule?.max).toBe(CHAT_RETENTION_DAYS_MAX)
      expect(rule?.max).toBe(365)
      expect(rule?.mustBeInteger).toBe(true)
      expect(rule?.whyZeroIsRefused).toBeTruthy()
    })
  })

  describe('InstanceConfigDomainService getters for chat', () => {
    let service: InstanceConfigDomainService
    let mockConfigRepository: jest.Mocked<ConfigRepository>
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      mockConfigRepository = {
        getByKey: jest.fn(),
        saveByKey: jest.fn(),
      } as unknown as jest.Mocked<ConfigRepository>

      service = new InstanceConfigDomainService(
        mockConfigRepository,
        { get: jest.fn() } as any
      )
    })

    test('getChatRetentionDays returns default 90 on missing row', async () => {
      mockConfigRepository.getByKey.mockRejectedValueOnce(notFoundError)
      expect(await service.getChatRetentionDays()).toBe(DEFAULT_CHAT_RETENTION_DAYS)
      expect(DEFAULT_CHAT_RETENTION_DAYS).toBe(90)
    })

    test('getChatRetentionDays returns stored value when in range', async () => {
      mockConfigRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.CHAT_RETENTION_DAYS, value: '60', type: 'number' })
      )
      expect(await service.getChatRetentionDays()).toBe(60)
    })

    test('getChatQuickRepliesDispatch falls back to Greek defaults quietly on missing row', async () => {
      mockConfigRepository.getByKey.mockRejectedValueOnce(notFoundError)
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      const result = await service.getChatQuickRepliesDispatch()
      expect(result).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH)
      expect(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH).toEqual([
        { el: 'Περίμενε 5 λεπτά ακόμα', en: 'Wait 5 more minutes' },
        { el: 'Άφησέ το στην πόρτα', en: 'Leave it at the door' },
        { el: 'Πήγαινέ το πίσω στο κατάστημα', en: 'Take it back to the restaurant' },
      ])
      // Quiet fallback: no warning logged
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    test('getChatQuickRepliesCourier falls back to Greek defaults quietly on missing row', async () => {
      mockConfigRepository.getByKey.mockRejectedValueOnce(notFoundError)
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      const result = await service.getChatQuickRepliesCourier()
      expect(result).toEqual(DEFAULT_CHAT_QUICK_REPLIES_COURIER)
      expect(DEFAULT_CHAT_QUICK_REPLIES_COURIER).toEqual([
        { el: 'Είμαι στην πόρτα, δεν απαντούν', en: "I'm at the door, no answer" },
        { el: 'Το φαγητό δεν είναι έτοιμο', en: "The food isn't ready" },
        { el: 'Θα αργήσω λίγο', en: "I'll be a little late" },
      ])
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    test('getChatQuickReplies falls back with a warning on bad stored list', async () => {
      // Stored list has an entry over 100 chars
      mockConfigRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({
          key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
          value: JSON.stringify(['x'.repeat(105)]),
          type: 'json',
        })
      )
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      const result = await service.getChatQuickRepliesDispatch()
      expect(result).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid ${ConfigKey.CHAT_QUICK_REPLIES_DISPATCH} in config`)
      )
      warnSpy.mockRestore()
    })

    test('getChatQuickReplies returns valid stored presets', async () => {
      mockConfigRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({
          key: ConfigKey.CHAT_QUICK_REPLIES_COURIER,
          value: JSON.stringify(['Έφτασα', 'Κατεβαίνω']),
          type: 'object',
        })
      )
      const result = await service.getChatQuickRepliesCourier()
      expect(result).toEqual([
        { el: 'Έφτασα', en: '' },
        { el: 'Κατεβαίνω', en: '' },
      ])
    })
  })
})
