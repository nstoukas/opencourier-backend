import { Prisma } from '@prisma/types'
import * as errors from 'src/errors'
import { PRISMA_UNIQUE_CONSTRAINT_ERROR } from 'src/prisma.util'
import { freeLoginEmail, isEmailTakenError } from './login-email'

// Spec 0078 (AC-18, AC-19), row 297: shared login email check for reactivating a rider or enabling a restaurant whose
// login was erased.
describe('login-email helpers (spec 0078 AC-18, AC-19, row 297)', () => {
  describe('freeLoginEmail', () => {
    // Minimal stand-in matching the EmailLookup interface used by freeLoginEmail.
    let users: { findUserWithEmailIgnoringCase: jest.Mock }

    beforeEach(() => {
      users = {
        findUserWithEmailIgnoringCase: jest.fn().mockResolvedValue(undefined),
      }
    })

    test('trims and lowercases a free email and checks it case-insensitively', async () => {
      const result = await freeLoginEmail(users, '  Kitchen.Volos@Coop.GR \t')

      expect(users.findUserWithEmailIgnoringCase).toHaveBeenCalledTimes(1)
      expect(users.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('kitchen.volos@coop.gr')
      expect(result).toBe('kitchen.volos@coop.gr')
    })

    test.each([null, undefined, '', '   ', '\t\n '])(
      'returns null without looking up when given %p',
      async (emptyValue) => {
        const result = await freeLoginEmail(users, emptyValue)

        expect(result).toBeNull()
        expect(users.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      }
    )

    test('throws CourierEmailTakenException (409) when another account uses the email in any spelling', async () => {
      users.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'taken@coop.gr' })

      const call = freeLoginEmail(users, '  TAKEN@Coop.GR ')
      await expect(call).rejects.toBeInstanceOf(errors.CourierEmailTakenException)
      await expect(call).rejects.toMatchObject({
        statusCode: 409,
        message: errors.COURIER_EMAIL_TAKEN_MESSAGE,
      })
      expect(users.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('taken@coop.gr')
    })
  })

  describe('isEmailTakenError', () => {
    test('returns true for a real Prisma P2002 error whose meta.target includes email', () => {
      const realArrayTarget = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        clientVersion: '5.3.1',
        meta: { target: ['email'] },
      })
      const realStringTarget = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        clientVersion: '5.3.1',
        meta: { target: 'User_email_key' },
      })

      expect(isEmailTakenError(realArrayTarget)).toBe(true)
      expect(isEmailTakenError(realStringTarget)).toBe(true)
    })

    test('returns true for a duck-typed PrismaClientKnownRequestError with code P2002 on email', () => {
      const duckTyped = Object.assign(new Error('Unique constraint failed'), {
        name: 'PrismaClientKnownRequestError',
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        meta: { target: ['email'] },
      })

      expect(isEmailTakenError(duckTyped)).toBe(true)
    })

    test('returns false for a P2002 error targeting another column or with no target', () => {
      const phoneTarget = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        clientVersion: '5.3.1',
        meta: { target: ['phoneNumber'] },
      })
      const noMeta = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        clientVersion: '5.3.1',
      })

      expect(isEmailTakenError(phoneTarget)).toBe(false)
      expect(isEmailTakenError(noMeta)).toBe(false)
    })

    // Row 297 review ruling 6: only a unique constraint error (P2002) counts as email taken, even if meta.target mentions email.
    test('returns false for a non-P2002 Prisma error even when meta.target names email', () => {
      const foreignKeyOnEmail = new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
        code: 'P2003',
        clientVersion: '5.3.1',
        meta: { target: ['email'] },
      })
      const notFoundWithEmail = new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '5.3.1',
        meta: { target: ['email'] },
      })

      expect(isEmailTakenError(foreignKeyOnEmail)).toBe(false)
      expect(isEmailTakenError(notFoundWithEmail)).toBe(false)
    })

    test('returns false for plain errors and non-Error values', () => {
      expect(isEmailTakenError(new Error('email duplicate'))).toBe(false)
      expect(isEmailTakenError(null)).toBe(false)
      expect(isEmailTakenError(undefined)).toBe(false)
      expect(
        isEmailTakenError({
          name: 'PrismaClientKnownRequestError',
          code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
          meta: { target: ['email'] },
        })
      ).toBe(false)
    })
  })
})
