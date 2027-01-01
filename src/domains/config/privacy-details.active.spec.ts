import { BadRequestException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { translate } from 'src/localization/translate'
import { emptiedPrivacyDetail, privacyDetailInUseRefusal, privacyDetailsToSave } from './privacy-details'

// Spec 0078 (AC-23): the co-op's four details. A detail can't be emptied while an approved notice exists, but saving
// the settings form with the detail unchanged still works.
describe('the co-op details (spec 0078, AC-23)', () => {
  describe('what is stored for what is typed', () => {
    test('trims, and leaves out a detail the save does not send', () => {
      expect(privacyDetailsToSave({ privacyControllerName: '  Coop Volos  ' })).toEqual({
        privacyControllerName: 'Coop Volos',
      })
    })

    test('a pasted two line address becomes one line', () => {
      expect(privacyDetailsToSave({ privacyControllerAddress: 'Ermou 1\r\n  38221 Volos' })).toEqual({
        privacyControllerAddress: 'Ermou 1, 38221 Volos',
      })
    })

    test('an empty text, spaces only, or a JSON null all clear the detail', () => {
      expect(privacyDetailsToSave({ privacyEmail: '', privacyPhone: '   ', privacyControllerName: null })).toEqual({
        privacyEmail: '',
        privacyPhone: '',
        privacyControllerName: '',
      })
    })

    test('an email must look like one, and the refusal is a coded 400', () => {
      expect(() => privacyDetailsToSave({ privacyEmail: 'not an email' })).toThrow(BadRequestException)
      try {
        privacyDetailsToSave({ privacyEmail: 'privacy@coop' })
      } catch (error) {
        expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'PRIVACY_EMAIL_INVALID' })
      }
      expect(privacyDetailsToSave({ privacyEmail: 'privacy@coop.gr' })).toEqual({ privacyEmail: 'privacy@coop.gr' })
    })

    test('a phone is digits with an optional plus, spaces and dashes allowed, kept as typed', () => {
      expect(privacyDetailsToSave({ privacyPhone: '+30 24210 12345' })).toEqual({ privacyPhone: '+30 24210 12345' })
      expect(privacyDetailsToSave({ privacyPhone: '(24210) 12-345' })).toEqual({ privacyPhone: '(24210) 12-345' })
      expect(() => privacyDetailsToSave({ privacyPhone: 'call me' })).toThrow(BadRequestException)
    })

    test('200 characters are allowed and 201 are refused', () => {
      expect(privacyDetailsToSave({ privacyControllerName: 'a'.repeat(200) }).privacyControllerName).toHaveLength(200)
      expect(() => privacyDetailsToSave({ privacyControllerName: 'a'.repeat(201) })).toThrow(BadRequestException)
    })
  })

  // Row 389: the refusal carries the setting's key, so each app can put the name on the box into the sentence.
  describe('a refused email or phone names its setting (row 389)', () => {
    const cases = [
      [
        'privacyEmail',
        'abc',
        'PRIVACY_EMAIL_INVALID',
        'privacyEmail must be an email address, for example privacy@example.coop',
      ],
      [
        'privacyPhone',
        '12',
        'PRIVACY_PHONE_INVALID',
        'privacyPhone must be a phone number: digits, optionally starting with +, for example +30 24210 12345',
      ],
    ] as const

    test.each(cases)('%s "%s" answers %s with the setting, the English message unchanged', (setting, typed, code, message) => {
      let refusal: unknown
      try {
        privacyDetailsToSave({ [setting]: typed })
      } catch (error) {
        refusal = (error as BadRequestException).getResponse()
      }
      expect(refusal).toEqual({ statusCode: 400, code, params: { setting }, message })
    })

    test.each(cases)('the words for %s hold {{setting}} in both languages and no key of their own', (setting, _typed, code) => {
      for (const words of [en, el]) {
        const template = words.server.error[code]
        expect(template).toContain('{{setting}}')
        expect(template).not.toContain(setting)
      }
      for (const language of ['en', 'el'] as const) {
        const text = translate(language, `server.error.${code}`, { setting: 'NAME ON THE BOX' })
        expect(text).toContain('NAME ON THE BOX')
        expect(text).not.toContain('{{')
        expect(text).not.toContain(setting)
      }
    })
  })

  describe('what counts as emptying a detail', () => {
    test('a detail sent empty while it holds something is emptied', () => {
      expect(emptiedPrivacyDetail({ privacyEmail: '' }, { privacyEmail: 'a@b.gr' })).toBe('privacyEmail')
    })

    test('a detail sent empty that was empty already empties nothing', () => {
      expect(emptiedPrivacyDetail({ privacyEmail: '' }, { privacyEmail: '' })).toBeUndefined()
    })

    test('a detail changed to another text, or not sent, empties nothing', () => {
      expect(emptiedPrivacyDetail({ privacyEmail: 'new@b.gr' }, { privacyEmail: 'a@b.gr' })).toBeUndefined()
      expect(emptiedPrivacyDetail({}, { privacyEmail: 'a@b.gr' })).toBeUndefined()
    })

    test('the refusal is coded PRIVACY_DETAIL_IN_USE and names the setting', () => {
      const refusal = privacyDetailInUseRefusal('privacyPhone')
      expect(refusal.code).toBe('PRIVACY_DETAIL_IN_USE')
      expect(refusal.params).toEqual({ setting: 'privacyPhone' })
      expect(refusal.message).toContain('privacyPhone')
    })
  })

  // The same save the admin page makes, on a settings table in memory (as privacy-period-settings.active.spec.ts).
  describe('saving the settings', () => {
    let stored: Map<string, string>
    let approvedNotices: number
    let service: InstanceConfigDomainService

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      stored = new Map()
      approvedNotices = 0
      const tx = {
        $executeRaw: jest.fn(),
        settingChange: { create: jest.fn() },
        // The count of approved notice versions, which is what the guard asks.
        privacyNoticeVersion: { count: jest.fn(async () => approvedNotices) },
      }
      const repository = {
        // The full read asks for all the rows at once (row 440); this fake answers for them itself.
        snapshot: async (): Promise<unknown> => repository,
        getByKey: async (key: string) => {
          const value = stored.get(key)
          if (value === undefined) throw Object.assign(new Error('No row'), { name: 'NotFoundError' })
          return new ConfigEntity({
            key,
            value,
            type: key.startsWith('privacy') ? 'string' : key === 'details' ? 'object' : 'number',
          } as never)
        },
        saveByKey: async (key: string, value: unknown) => stored.set(key, String(value)),
        inTransaction: (work: (t: unknown) => Promise<unknown>) => work(tx),
      }
      service = new InstanceConfigDomainService(
        repository as unknown as ConfigRepository,
        { get: () => '200' } as unknown as ConfigService
      )
    })

    afterEach(() => jest.restoreAllMocks())

    const save = (settings: Record<string, unknown>) => service.setInstanceConfigSettings(settings as never, 'admin-1')

    test('the four details start empty', async () => {
      expect(await service.getPrivacyDetails()).toEqual({
        privacyControllerName: '',
        privacyControllerAddress: '',
        privacyEmail: '',
        privacyPhone: '',
      })
    })

    test('saved details come back on the settings page and from the reader', async () => {
      await save({ privacyEmail: ' privacy@coop.gr ', privacyControllerName: 'Coop' })
      expect((await service.getPrivacyDetails()).privacyEmail).toBe('privacy@coop.gr')
      const page = await service.getInstanceConfigSettings()
      expect(page).toMatchObject({ privacyEmail: 'privacy@coop.gr', privacyControllerName: 'Coop' })
    })

    test('with no approved notice a detail can be emptied', async () => {
      await save({ privacyEmail: 'privacy@coop.gr' })
      await save({ privacyEmail: '' })
      expect((await service.getPrivacyDetails()).privacyEmail).toBe('')
    })

    test('with an approved notice, emptying a detail is a 400 PRIVACY_DETAIL_IN_USE and the detail stays', async () => {
      await save({ privacyEmail: 'privacy@coop.gr' })
      approvedNotices = 1
      const failure = await save({ privacyEmail: '' }).catch((error) => error)
      expect(failure).toBeInstanceOf(BadRequestException)
      expect(failure.getResponse()).toMatchObject({
        statusCode: 400,
        code: 'PRIVACY_DETAIL_IN_USE',
        params: { setting: 'privacyEmail' },
      })
      expect((await service.getPrivacyDetails()).privacyEmail).toBe('privacy@coop.gr')
    })

    test('with an approved notice, emptying one detail loses nothing else of the same save', async () => {
      await save({ privacyEmail: 'privacy@coop.gr', privacyPhone: '+302421012345' })
      approvedNotices = 2
      await expect(save({ privacyPhone: '', privacyEmail: 'new@coop.gr' })).rejects.toBeInstanceOf(BadRequestException)
      expect(await service.getPrivacyDetails()).toMatchObject({
        privacyEmail: 'privacy@coop.gr',
        privacyPhone: '+302421012345',
      })
    })

    test('with an approved notice, saving the form with the detail unchanged still works', async () => {
      await save({ privacyEmail: 'privacy@coop.gr' })
      approvedNotices = 1
      await expect(save({ privacyEmail: 'privacy@coop.gr' })).resolves.not.toThrow()
    })

    test('with an approved notice, a detail that is empty and sent empty again still saves (a full form)', async () => {
      approvedNotices = 1
      await expect(save({ privacyPhone: '' })).resolves.not.toThrow()
    })

    test('with an approved notice, changing a detail to another text works', async () => {
      await save({ privacyEmail: 'privacy@coop.gr' })
      approvedNotices = 1
      await save({ privacyEmail: 'new@coop.gr' })
      expect((await service.getPrivacyDetails()).privacyEmail).toBe('new@coop.gr')
    })

    test('the old single privacy text is not stored: an older admin page that sends it has it dropped', async () => {
      await save({ details: { name: 'Coop', privacyPolicyContent: 'old text' } })
      const details = await service.getDetails()
      expect(details).not.toHaveProperty('privacyPolicyContent')
      expect(details.name).toBe('Coop')
    })
  })

  // Row 384: the privacy phone is printed in the notice, so it stays as typed, but without a 0 no phone can dial.
  describe('the privacy phone and the extra 0 (row 384)', () => {
    test.each([
      ['+30 (0)24210 12345', '+30 24210 12345'],
      ['+30 0 24210 12345', '+30 24210 12345'],
      ['0030 (0) 24210-12345', '0030 24210-12345'],
      ['+30(0)6912345678', '+306912345678'],
    ])('%j is saved as %j', (typed, saved) => {
      expect(privacyDetailsToSave({ privacyPhone: typed })).toEqual({ privacyPhone: saved })
    })

    test.each(['+33 (0)6 12 34 56 78', '+39 06 1234 5678', '24210 12345'])('%j is kept as typed', (typed) => {
      expect(privacyDetailsToSave({ privacyPhone: typed })).toEqual({ privacyPhone: typed })
    })

    test.each(['+300', '+30012345678', '+30 (0)2421', '(+30) (0)24210 12345'])(
      '%j would keep a 0 after +30: refused as a phone',
      (typed) => {
        try {
          privacyDetailsToSave({ privacyPhone: typed })
          throw new Error('It was not refused')
        } catch (error) {
          expect(error).toBeInstanceOf(BadRequestException)
          expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'PRIVACY_PHONE_INVALID' })
        }
      }
    )

    test('an email and a name that hold such a number are left alone', () => {
      const name = 'Co-op +30 (0)24210 12345'
      expect(privacyDetailsToSave({ privacyControllerName: name, privacyEmail: 'a+30(0)2421012345@coop.gr' })).toEqual({
        privacyControllerName: name,
        privacyEmail: 'a+30(0)2421012345@coop.gr',
      })
    })
  })

  // Row 384: the length is checked before the pattern that drops the 0, which is slow on a very long text.
  test('a very long hostile privacy phone is refused quickly (row 384)', () => {
    const hostile = '+300' + ' '.repeat(100_000) + 'x'
    const started = Date.now()

    expect(() => privacyDetailsToSave({ privacyPhone: hostile })).toThrow(BadRequestException)

    expect(Date.now() - started).toBeLessThan(500)
  })
})
