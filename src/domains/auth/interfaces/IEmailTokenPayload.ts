export interface IEmailTokenPayload {
  sub: string
  email: string
  role: string[]
  // Spec 0117: the rider's sign in this token belongs to (a CourierLogin id). Only in riders' tokens.
  loginId?: string
}
