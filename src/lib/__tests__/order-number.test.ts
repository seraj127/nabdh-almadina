import { describe, expect, it } from 'vitest'
import { isOrderNumberUniqueConflict } from '../order-number'

describe('isOrderNumberUniqueConflict', () => {
  it('recognizes Prisma P2002 conflicts targeting orderNumber', () => {
    expect(isOrderNumberUniqueConflict({ code: 'P2002', meta: { target: ['orderNumber'] } })).toBe(true)
  })

  it('recognizes the named order-number unique constraint', () => {
    expect(isOrderNumberUniqueConflict({ code: 'P2002', message: 'Unique constraint failed on Order_orderNumber_key' })).toBe(true)
  })

  it('does not retry unrelated unique conflicts', () => {
    expect(isOrderNumberUniqueConflict({ code: 'P2002', meta: { target: ['email'] } })).toBe(false)
  })

  it('does not retry non-unique errors', () => {
    expect(isOrderNumberUniqueConflict({ code: 'P2025', message: 'orderNumber missing' })).toBe(false)
    expect(isOrderNumberUniqueConflict(new Error('orderNumber'))).toBe(false)
  })
})
