/**
 * Writes supplier prices found by a documentary sweep into product_prices.
 *
 *   npm run sweep-prices -- <results.json>            # show what it would change
 *   npm run sweep-prices -- <results.json> --apply    # write it
 *
 * WHY THIS EXISTS, AND HOW IT DIFFERS FROM npm run prices
 *
 * load-prices.ts loads prices/china-stock-prices.json, which is built from ONE document:
 * the China Stock Price File, compiled on 6 October 2026. That file covers 96 products
 * and prices 65 of ours. The rest were never going to come from it -- some because the
 * file genuinely has no row, some because it prices a near neighbour (the 600ml teapot,
 * not the 900ml), and 34 because they are held outside Mercium and the file prices
 * Mercium imports only.
 *
 * Those gaps are closable only by going back to the underlying invoices, quotations and
 * order sheets. This script takes the result of that search and writes it, with the
 * provenance of each figure, so any number on a franchise invoice can be traced to a
 * document, a sheet and a row.
 *
 * WHAT IT WILL NOT DO
 *
 * It writes a price only where the input says the figure was verified at its source and
 * is an EXACT match for the product. A near match -- a price for a similar item -- is
 * recorded as a gap reason naming the near match, never as a price. The difference
 * matters: a gap makes somebody ask, a wrong price just gets invoiced.
 *
 * Writes only to our own database. It never calls Mintsoft and never emails anyone.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface SweptPrice {
  productId: number
  productName: string
  unitPrice: number
  currency: string
  unitBasis: string
  perUnitDerivation?: string
  docDate?: string
  orderNo?: string
  sourceFile: string
  sourceFileId?: string
  sourceLocation: string
  exactMatch: boolean
  confidence: string
  note?: string
  correction?: string
}

export interface SweptGap {
  productId: number
  productName: string
  reason: string
}

export interface SweepResults {
  confirmed?: SweptPrice[]
  notFound?: SweptGap[]
}

const q = (v: string | number | null): string =>
  v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`

/**
 * The note that travels with the figure.
 *
 * Deliberately verbose: in six months the question about any of these will be "where did
 * this number come from", and the answer has to be in the row rather than in a chat log.
 */
export function provenance(p: SweptPrice): string {
  const bits = [
    `Found by documentary sweep in ${p.sourceFile}, ${p.sourceLocation}.`,
    p.perUnitDerivation ? `Per unit derived: ${p.perUnitDerivation}.` : '',
    p.correction ? `Corrected on verification: ${p.correction}.` : '',
    p.note ?? '',
  ]
  return bits.filter((b) => b.trim().length > 0).join(' ')
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const APPLY = argv.includes('--apply')
  const LOCAL = argv.includes('--local')
  const path = argv.find((a) => !a.startsWith('--'))
  if (!path) throw new Error('usage: sweep-prices <results.json> [--apply] [--local]')

  const ok = (s: string) => `\x1b[32m${s}\x1b[0m`
  const warn = (s: string) => `\x1b[33m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

  const results = JSON.parse(readFileSync(path, 'utf8')) as SweepResults
  const confirmed = results.confirmed ?? []
  const notFound = results.notFound ?? []

  const statements: string[] = []
  let priced = 0, asGap = 0, gaps = 0

  console.log(`\nSupplier prices from a sweep of the China stock documents.`
    + `${APPLY ? '' : dim('  (dry run — nothing will be written)')}\n`)

  for (const p of confirmed) {
    if (!p.exactMatch) {
      /**
       * A near match becomes a REASON, never a price.
       *
       * "The file prices the 600ml pot" is a useful thing for a report to say. The 600ml
       * price standing in for the 900ml pot is an invoice that is quietly wrong, and
       * nothing downstream would ever catch it.
       */
      const reason = `No exact supplier price found. Nearest on file: ${p.currency} ${p.unitPrice} `
        + `${p.unitBasis} in ${p.sourceFile} (${p.sourceLocation}), which is a different `
        + `specification — not used as this product's price.`
      statements.push(
        `INSERT INTO product_prices (product_id, basis, unit_price, gap_reason, currency, matched_by, note, loaded_at)`
        + ` VALUES (${p.productId}, 'supplier', NULL, ${q(reason)}, 'GBP', 'alias', ${q(provenance(p))}, datetime('now'))`
        + ` ON CONFLICT(product_id) DO UPDATE SET basis='supplier', unit_price=NULL,`
        + ` gap_reason=excluded.gap_reason, matched_by='alias', note=excluded.note, loaded_at=datetime('now')`,
      )
      asGap += 1
      console.log(`${warn('~')} ${p.productName.slice(0, 42).padEnd(44)}${dim(`near match only (${p.currency} ${p.unitPrice}) — left unpriced`)}`)
      continue
    }

    statements.push(
      `INSERT INTO product_prices (product_id, basis, unit_price, gap_reason, currency, quoted_unit,`
      + ` source_file, source_doc, doc_date, order_no, matched_by, note, loaded_at)`
      + ` VALUES (${p.productId}, 'supplier', ${p.unitPrice}, NULL, ${q(p.currency || 'GBP')},`
      + ` ${q(p.unitBasis)}, ${q(p.sourceFile)}, ${q(p.sourceLocation)}, ${q(p.docDate ?? null)},`
      + ` ${q(p.orderNo ?? null)}, 'alias', ${q(provenance(p))}, datetime('now'))`
      + ` ON CONFLICT(product_id) DO UPDATE SET basis='supplier', unit_price=excluded.unit_price,`
      + ` gap_reason=NULL, currency=excluded.currency, quoted_unit=excluded.quoted_unit,`
      + ` source_file=excluded.source_file, source_doc=excluded.source_doc, doc_date=excluded.doc_date,`
      + ` order_no=excluded.order_no, matched_by='alias', note=excluded.note, loaded_at=datetime('now')`,
    )
    priced += 1
    console.log(`${ok('+')} ${p.productName.slice(0, 42).padEnd(44)}${(p.currency + ' ' + p.unitPrice.toFixed(2)).padStart(10)}  `
      + dim(`${p.unitBasis} · ${p.docDate ?? 'undated'} · ${p.sourceFile.slice(0, 40)}`))
  }

  for (const g of notFound) {
    if (confirmed.some((c) => c.productId === g.productId)) continue
    statements.push(
      `INSERT INTO product_prices (product_id, basis, unit_price, gap_reason, currency, matched_by, loaded_at)`
      + ` VALUES (${g.productId}, 'supplier', NULL, ${q(g.reason)}, 'GBP', 'alias', datetime('now'))`
      + ` ON CONFLICT(product_id) DO UPDATE SET gap_reason=excluded.gap_reason, loaded_at=datetime('now')`,
    )
    gaps += 1
  }

  if (gaps > 0) {
    console.log(dim(`\n${gaps} product(s) recorded with the reason no price could be found, so the`))
    console.log(dim('report can say why rather than showing a blank.'))
  }

  console.log(`\n${priced} price(s) to write, ${asGap} near-match(es) left unpriced on purpose, `
    + `${gaps} gap reason(s).`)
  console.log(dim('Run "npm run recharge" afterwards to turn new costs into franchise prices.'))

  if (statements.length === 0) { console.log(); return }
  if (!APPLY) { console.log(dim('\nRe-run with --apply to write them.\n')); return }

  const dir = mkdtempSync(join(tmpdir(), 'sweep-prices-'))
  const file = join(dir, 'sweep-prices.sql')
  try {
    writeFileSync(file, `${statements.map((s) => `${s};`).join('\n')}\n`, 'utf8')
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'mintsoft-portal', LOCAL ? '--local' : '--remote', '--file', file],
      { encoding: 'utf8', stdio: 'inherit', maxBuffer: 32 * 1024 * 1024 },
    )
    console.log(ok(`\nWrote ${statements.length} row(s).\n`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) main()
