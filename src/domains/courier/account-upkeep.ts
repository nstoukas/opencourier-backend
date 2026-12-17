// Spec 0051 (row 108): rider account upkeep. The sentences admins and riders read, in one place.

export const ACCOUNT_SENTENCES = {
  holdsJob: 'This rider holds a job. Move it first.',
  inSos: 'This rider has an open SOS. Close it first.',
  isAdmin: 'This login is also an admin. Take the admin role away first.',
  alreadyDeactivated: "This rider's account is already deactivated.",
  notDeactivated: "This rider's account is not deactivated.",
  // Spec 0078 (AC-11): recordsRetentionYears after they left, their name and login were erased.
  erased: "This rider's details were erased, so the account can't be reactivated. Create a new one.",
  // Spec 0078 (AC-18): their login was erased at their request, so they come back only with a new email.
  needsEmail: "This rider's login was erased. Give a new email to reactivate the account.",
  justOffered: 'This rider was just offered a job. Try again in a moment.',
  wrongCurrentPassword: 'Your current password is not right.',
  samePassword: 'Your new password must be different from the current one.',
  tooManyTries: 'Too many wrong passwords. Try again in an hour.',
}

// Cross check 7: what other doors answer for a deactivated rider (409).
export const RIDER_DEACTIVATED_SENTENCE = "This rider's account is deactivated."

// Row 219: what an admin's reassign or hand offer answers for an Offline rider (409): nobody would see the job.
export const RIDER_OFFLINE_SENTENCE = 'This rider is Offline, so they cannot be given a job.'

// Spec 0069 (AC-4): what a withdraw with "also set this rider Offline" answers (409) when the rider holds a job: Offline
// would not end it, so the tick is only for a rider with nothing in hand. Nothing is written.
export const RIDER_HAS_JOB_SENTENCE = 'This rider has a job in progress, so they are not set Offline.'

// Cross check 1 and AC-1: the reason a representative gives, 1 to 300 characters after trimming.
export const DEACTIVATION_REASON_MAX = 300
