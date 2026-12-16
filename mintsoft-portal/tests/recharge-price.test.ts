/**
 * What a franchise is charged, to the penny.
 *
 * Franchise price = our own sites' price + 10% (Ross, 16 December 2026). This is the
 * number that reaches a franchisee's invoice, so the rounding is the test. The obvious
 * implementation -- Math.round(price * markup * 100) / 100 -- underprices every exact
 * half-penny that binary floating point lands just below: 1.15 * 1.10 is 1.265 in decimal
 * and 1.2649999999999999 in binary. It would have charged £1.26 for a £1.15 item, and
 * nobody queries an invoice that is a penny light.
 */
import { describe, expect, it } from 'vitest'
import { charge, MARKUP } from '../scripts/set-recharge-prices.ts'

describe('site price plus markup, to the penny', () => {
  it('is 10% on the site price', () => {
    expect(MARKUP).toBe(1.10)
  })

  it('rounds an exact half-penny up, as money does', () => {
    // Each lands on a precise half-penny at 10%. The first two are the ones floating
    // point puts just under the half, which the naive implementation rounds down.
    expect(charge(1.15)).toBe(1.27)    // 1.265
    expect(charge(17.15)).toBe(18.87)  // 18.865
    expect(charge(0.15)).toBe(0.17)    // 0.165
    expect(charge(0.35)).toBe(0.39)    // 0.385
  })

  it('is never below the honest decimal answer', () => {
    // The property that matters: the charge must not come out under what the arithmetic
    // says, which is the direction the bug went and the direction that loses money.
    // Integer pence times 110, halves rounded up: no floating point in the reference.
    for (let pence = 1; pence <= 20000; pence++) {
      const exact = Math.floor((pence * 110 + 50) / 100) / 100
      expect(charge(pence / 100), `price £${(pence / 100).toFixed(2)}`).toBe(exact)
    }
  })

  it('prices the real site prices in the December file', () => {
    expect(charge(4.54)).toBe(4.99)      // ramen bowl, orange line
    expect(charge(50.53)).toBe(55.58)    // chair
    expect(charge(135.56)).toBe(149.12)  // hand held blender
    expect(charge(3014.45)).toBe(3315.90) // dragon lantern
    expect(charge(0.03)).toBe(0.03)      // straw: 3.3p, still a sane penny figure
  })

  it('charges nothing for nothing', () => {
    expect(charge(0)).toBe(0)
  })

  it('takes the markup as given, so changing it is one number', () => {
    expect(charge(1.00, 1.35)).toBe(1.35)
    expect(charge(1.00, 1.00)).toBe(1.00)
  })
})
