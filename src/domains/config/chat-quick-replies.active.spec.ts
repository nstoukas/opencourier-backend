import { BadRequestException, Logger } from '@nestjs/common'
import {
  DEFAULT_CHAT_QUICK_REPLIES_COURIER,
  DEFAULT_CHAT_QUICK_REPLIES_DISPATCH,
  DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
  DEFAULT_FEE_PERCENTAGE_AMOUNT,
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
        // The full read asks for all the rows at once (row 440); this fake answers for them itself.
        snapshot: async (): Promise<unknown> => mockConfigRepository,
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
  // Row 260 (Done when: "quick replies are kept per audience"): dispatch's presets in a restaurant's thread are their
  // own co-op setting, chatQuickRepliesDispatchPartner, read and saved like the two other lists and never mixed with them.
  describe('row 260: chatQuickRepliesDispatchPartner, dispatch presets for restaurants', () => {
    let service: InstanceConfigDomainService
    let configRepository: jest.Mocked<ConfigRepository>
    let mockTx: any
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'
    const partnerKey = ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER

    beforeEach(() => {
      mockTx = { $executeRaw: jest.fn(), settingChange: { create: jest.fn() } }
      configRepository = {
        // The full read asks for all the rows at once (row 440); this fake answers for them itself.
        snapshot: async (): Promise<unknown> => configRepository,
        getByKey: jest.fn().mockRejectedValue(notFoundError),
        saveByKey: jest.fn(),
        inTransaction: jest.fn((callback) => callback(mockTx)),
      } as any
      const fileConfigService = {
        get: jest.fn().mockImplementation((key: string) => (key === DEFAULT_FEE_PERCENTAGE_AMOUNT ? '10' : '200')),
      } as any
      service = new InstanceConfigDomainService(configRepository, fileConfigService)
    })

    test('the key is its own ConfigKey, apart from the riders\' list', () => {
      expect(partnerKey).toBe('chatQuickRepliesDispatchPartner')
      expect(partnerKey).not.toBe(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH)
      expect(partnerKey).not.toBe(ConfigKey.CHAT_QUICK_REPLIES_COURIER)
    })

    test('no stored row reads quietly as the three restaurant defaults, each in Greek and English', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      const result = await service.getChatQuickRepliesDispatchPartner()

      expect(configRepository.getByKey).toHaveBeenCalledWith(partnerKey)
      expect(result).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER)
      expect(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER).toEqual([
        { el: 'Ψάχνουμε διανομέα, θα σας ενημερώσουμε', en: "We're finding a rider and will let you know" },
        { el: 'Ο διανομέας έρχεται', en: 'The rider is on the way' },
        { el: 'Το ελέγχουμε και επανερχόμαστε', en: "We're checking and will get back to you" },
      ])
      // Written for restaurants: none of the riders' presets.
      for (const preset of DEFAULT_CHAT_QUICK_REPLIES_DISPATCH) {
        expect(result).not.toContainEqual(preset)
      }
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    test('the defaults come back as copies: changing what was read never changes the defaults', async () => {
      const result = await service.getChatQuickRepliesDispatchPartner()
      ;(result[0] as { en: string }).en = 'changed'
      expect(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER[0]?.en).toBe("We're finding a rider and will let you know")
    })

    test('a stored list is read from its own row and returned trimmed', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === partnerKey) {
          return new ConfigEntity({
            key: partnerKey,
            value: JSON.stringify([{ el: '  Ερχόμαστε  ', en: ' Coming ' }]),
            type: 'object',
          })
        }
        throw notFoundError
      })

      expect(await service.getChatQuickRepliesDispatchPartner()).toEqual([{ el: 'Ερχόμαστε', en: 'Coming' }])
    })

    test('a stored list that breaks the rule reads as the defaults, with a warning naming the key', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({ key: partnerKey, value: JSON.stringify(['x'.repeat(101)]), type: 'object' })
      )
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      expect(await service.getChatQuickRepliesDispatchPartner()).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`Invalid ${partnerKey} in config`))
      warnSpy.mockRestore()
    })

    test('the settings answer carries the restaurant list beside the riders\' list', async () => {
      const settings = await service.getInstanceConfigSettings()

      expect(settings.chatQuickRepliesDispatchPartner).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER)
      expect(settings.chatQuickRepliesDispatch).toEqual(DEFAULT_CHAT_QUICK_REPLIES_DISPATCH)
    })

    describe('saving', () => {
      const refusedWith = async (value: unknown, sentence: string) => {
        const promise = service.setInstanceConfigSettings(
          { chatQuickRepliesDispatchPartner: value as any },
          'admin-user-1'
        )
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(sentence)
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      }

      test('9 presets are refused, naming chatQuickRepliesDispatchPartner, and nothing is written', async () => {
        await refusedWith(
          ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
          'chatQuickRepliesDispatchPartner can have at most 8 presets'
        )
      })

      test('a 101 character preset is refused, naming chatQuickRepliesDispatchPartner, and nothing is written', async () => {
        await refusedWith(
          [{ el: 'Εντάξει', en: 'a'.repeat(101) }],
          'chatQuickRepliesDispatchPartner: each preset can be at most 100 characters'
        )
      })

      test('a preset empty in both languages is refused, naming chatQuickRepliesDispatchPartner, and nothing is written', async () => {
        await refusedWith([{ el: '  ', en: '' }], 'chatQuickRepliesDispatchPartner cannot have an empty preset')
      })

      test('a value that is not a list is refused, naming chatQuickRepliesDispatchPartner', async () => {
        await refusedWith('Ερχόμαστε', 'chatQuickRepliesDispatchPartner must be a list of presets')
      })

      test('8 presets of 100 characters are accepted (the limits are the same as the other lists)', async () => {
        const eight = Array.from({ length: 8 }, (_, i) => ({ el: `${i}`.padEnd(100, 'α'), en: '' }))
        await service.setInstanceConfigSettings({ chatQuickRepliesDispatchPartner: eight }, 'admin-user-1')
        expect(configRepository.saveByKey).toHaveBeenCalledWith(partnerKey, eight, mockTx)
      })

      test('a good list is saved trimmed under its own key only, with its history row', async () => {
        await service.setInstanceConfigSettings(
          { chatQuickRepliesDispatchPartner: [{ el: '  Ερχόμαστε ', en: ' Coming  ' }] },
          'admin-user-1'
        )

        expect(configRepository.saveByKey).toHaveBeenCalledWith(partnerKey, [{ el: 'Ερχόμαστε', en: 'Coming' }], mockTx)
        const savedKeys = configRepository.saveByKey.mock.calls.map((call) => call[0])
        expect(savedKeys).not.toContain(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH)
        expect(savedKeys).not.toContain(ConfigKey.CHAT_QUICK_REPLIES_COURIER)

        expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
        expect(mockTx.settingChange.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            key: 'chatQuickRepliesDispatchPartner',
            oldValue: DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
            newValue: [{ el: 'Ερχόμαστε', en: 'Coming' }],
            changedByUserId: 'admin-user-1',
          }),
        })
      })

      test('saving the riders\' list leaves the restaurant list alone', async () => {
        await service.setInstanceConfigSettings(
          { chatQuickRepliesDispatch: [{ el: 'Περίμενε', en: 'Wait' }] },
          'admin-user-1'
        )
        const savedKeys = configRepository.saveByKey.mock.calls.map((call) => call[0])
        expect(savedKeys).toContain(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH)
        expect(savedKeys).not.toContain(partnerKey)
      })
    })
  })
})
