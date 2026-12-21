/** Identify only Prisma unique-constraint conflicts for the orderNumber field. */
export function isOrderNumberUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; message?: unknown; meta?: { target?: unknown } }
  if (candidate.code !== 'P2002') return false
  const target = Array.isArray(candidate.meta?.target)
    ? candidate.meta.target.join(' ')
    : String(candidate.meta?.target ?? '')
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return /orderNumber/i.test(`${target} ${message}`)
}
