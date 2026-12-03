/**
 * Writing swept prices, and the one rule that stops a wrong one being invoiced.
 *
 * The China Stock Price File prices 65 of our products. The rest can only be closed by
 * going back to the invoices and quotations, and that search turns up two kinds of
 * answer: the price of THIS product, and the price of something near it. The second is
 * the dangerous one. "The file prices the 600ml teapot" is a useful thing for a report to
 * say; the 600ml price standing in as the 900ml pot's cost is a franchise invoice that is
 * quietly wrong, and nothing downstream would catch it — the figure looks exactly like a
 * real one.
 *
 * So a near match is recorded as a REASON, never as a price, and that is what these
 * tests pin down.
 */
import { describe, expect, it } from 'vitest'
import { provenance, type SweptPrice } from '../scripts/apply-sweep-prices.ts'

const price = (over: Partial<SweptPrice> = {}): SweptPrice => ({
  productId: 15,
  productName: 'CAST IRON TEA POT (900ML) - MRK008',
  unitPrice: 6.89,
  currency: 'GBP',
  unitBasis: 'per piece',
  docDate: '2025-12-03',
  orderNo: '251203',
  sourceFile: 'Quotation of AA factory 1 Ltd 251203.xlsx',
  sourceLocation: 'Sheet1 row 14',
  exactMatch: true,
  confidence: 'high',
  ...over,
})

describe('the provenance written with every figure', () => {
  it('names the document and the place in it', () => {
    const note = provenance(price())
    expect(note).toContain('Quotation of AA factory 1 Ltd 251203.xlsx')
    expect(note).toContain('Sheet1 row 14')
  })

  it('records the arithmetic when a per-unit price was divided out of a pack', () => {
    // Several of these are quoted per pack while the portal orders by the unit, and the
    // division is exactly the step somebody will want to re-check.
    const note = provenance(price({
      unitBasis: 'per pack of 50',
      perUnitDerivation: 'GBP 5.39 per pack of 50 = GBP 0.1078 each',
    }))
    expect(note).toContain('GBP 5.39 per pack of 50 = GBP 0.1078 each')
  })

  it('records a correction made during verification, rather than hiding it', () => {
    const note = provenance(price({ correction: 'sweep read 6.98; the cell says 6.89' }))
    expect(note).toContain('sweep read 6.98; the cell says 6.89')
  })
})

describe('a near match', () => {
  /**
   * Driven through the SQL the script builds, because the rule lives in which statement
   * it chooses — asserting on a helper would not have caught it writing the price.
   */
  const sqlFor = async (p: SweptPrice): Promise<string> => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { main } = await import('../scripts/apply-sweep-prices.ts')
    const dir = mkdtempSync(join(tmpdir(), 'sweep-test-'))
    const file = join(dir, 'r.json')
    writeFileSync(file, JSON.stringify({ confirmed: [p], notFound: [] }))
    const lines: string[] = []
    const realLog = console.log
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')) }
    try { main([file]) } finally { console.log = realLog; rmSync(dir, { recursive: true, force: true }) }
    return lines.join('\n')
  }

  it('is never written as this product’s price', async () => {
    const out = await sqlFor(price({ exactMatch: false }))
    // The dry run reports it as left unpriced, not as a price.
    expect(out).toMatch(/near match only/)
    expect(out).toMatch(/left unpriced/)
    expect(out).toMatch(/1 near-match\(es\) left unpriced on purpose/)
    expect(out).toMatch(/0 price\(s\) to write/)
  })

  it('is written as an exact price when it really is the product', async () => {
    const out = await sqlFor(price({ exactMatch: true }))
    expect(out).toMatch(/1 price\(s\) to write/)
    expect(out).not.toMatch(/near match only/)
  })
})
