/**
 * Sets what a franchise is charged for a product, from our own sites' price.
 *
 *   npm run recharge              # show what it would change, write nothing
 *   npm run recharge -- --apply   # write it
 *
 * WHY THIS EXISTS
 *
 * Franchise sites are recharged and corporate sites never are, so the catalogue shows a
 * franchisee a price, the approval queue totals it, and approval freezes it onto the order.
 * This script fills products.recharge_unit_price, which is the price all of that reads.
 *
 * THE RULE
 *
 * The site price plus 10%, to the penny. Ross set it on 16 December 2026, replacing the
 * October rule of supplier cost plus 15%.
 *
 * The site price is what npm run prices loads into product_prices: the China stock price
 * file of 16 December 2026, column "Est. price with duty and VAT, before shipping" -- the
 * latest goods price from Cici's quotations plus estimated duty (2.7%) and import VAT (20%).
 * It still excludes shipping. Run npm run prices first, then this.
 *
 * Products with no site price are left NULL rather than set to zero. An approver can still
 * send them at nothing (Ross, 16 December 2026), but the screen says so before they do,
 * and a NULL keeps saying it where a zero would look like a real price.
 *
 * Writes only to our own database. It never calls Mintsoft.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Ross, 16 December 2026: franchise = site price + 10%. Change it here and re-run; the dry run shows every movement. */
export const MARKUP = 1.10

/**
 * Cost plus the markup, to the penny, rounding a half-penny up as money does.
 *
 * `Math.round(cost * MARKUP * 100) / 100` is the obvious way to write this and it is
 * wrong. 1.15 * 1.10 is exactly 1.265, but in binary floating point it comes out as
 * 1.2649999999999999, so Math.round takes it DOWN to 1.26. A £1.15 item would have been
 * charged £1.26 rather than £1.27, and so would every other exact half-penny -- a systematic underprice on a franchise invoice, in the one
 * direction nobody ever queries.
 *
 * So the half is compared with a tolerance far finer than a penny and far coarser than
 * the representation error, and ties go up.
 */
export const charge = (cost: number, markup: number = MARKUP): number => {
  const scaled = cost * markup * 100
  const whole = Math.floor(scaled)
  return (scaled - whole >= 0.5 - 1e-9 ? whole + 1 : whole) / 100
}

interface Row {
  id: number
  name: string
  cost: number | null
  gap_reason: string | null
  current: number | null
}

function main(): void {
  const APPLY = process.argv.includes('--apply')
  const LOCAL = process.argv.includes('--local')

  const ok = (s: string) => `\x1b[32m${s}\x1b[0m`
  const warn = (s: string) => `\x1b[33m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

  const sql = (statement: string): unknown => {
    const out = execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'mintsoft-portal', LOCAL ? '--local' : '--remote', '--json', '--command', statement],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    )
    const parsed: unknown = JSON.parse(out.slice(out.indexOf('[')))
    return (Array.isArray(parsed) ? parsed[0] : parsed) as unknown
  }

  const rows = (sql(
    `SELECT p.id, p.name, pp.unit_price AS cost, pp.gap_reason,
            p.recharge_unit_price AS current
       FROM products p
       LEFT JOIN product_prices pp ON pp.product_id = p.id
      WHERE p.active = 1
      ORDER BY p.name`,
  ) as { results: Row[] }).results

  console.log(`\nRecharge price = site price + ${Math.round((MARKUP - 1) * 100)}%.`
    + `${APPLY ? '' : dim('  (dry run — nothing will be written)')}\n`)

  const statements: string[] = []
  let priced = 0, unchanged = 0
  const cannotPrice = rows.filter((r) => r.cost === null)

  for (const r of rows) {
    if (r.cost === null) continue
    const to = charge(r.cost)
    if (r.current !== null && Math.abs(r.current - to) < 0.005) { unchanged++; continue }
    statements.push(
      `UPDATE products SET recharge_unit_price = ${to}, updated_at = datetime('now') WHERE id = ${r.id}`,
    )
    priced++
    const was = r.current === null ? 'unpriced' : `was £${r.current.toFixed(2)}`
    console.log(`${ok('·')} ${r.name.slice(0, 50).padEnd(52)}site £${r.cost.toFixed(2).padStart(8)}`
      + `  → charge £${to.toFixed(2).padStart(8)}   ${dim(was)}`)
  }

  if (cannotPrice.length > 0) {
    console.log(`\n${warn(String(cannotPrice.length))} product(s) have no site price, so they get no `
      + 'recharge price. A franchise order can still send them, at nothing, once the approver has been told:')
    for (const r of cannotPrice) {
      console.log(`    ${r.name.slice(0, 50).padEnd(52)}${dim(r.gap_reason ?? 'not in the price file at all')}`)
    }
  }

  console.log(`\n${priced} price(s) to set, ${unchanged} already correct, `
    + `${cannotPrice.length} that cannot be priced.`)

  if (!APPLY) {
    console.log(dim('\nRe-run with --apply to write them.\n'))
    return
  }
  // One file rather than 69 wrangler calls: those took minutes, and a run interrupted
  // halfway would leave some products priced and the rest not -- which, on a franchise
  // site, is the difference between a line that is charged and one that goes at nothing.
  const dir = mkdtempSync(join(tmpdir(), 'recharge-'))
  const path = join(dir, 'recharge.sql')
  try {
    writeFileSync(path, `${statements.map((s) => `${s};`).join('\n')}\n`, 'utf8')
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'mintsoft-portal', LOCAL ? '--local' : '--remote', '--file', path],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: 'inherit' },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(`\n${ok(`${statements.length} recharge price(s) written.`)}\n`)
}

/**
 * Run only when invoked, not when imported.
 *
 * The rounding above is the part worth testing, and a test has to import this module to
 * reach it. Without the guard that import runs the whole script -- every wrangler call,
 * and the writes too if --apply happened to be on the command line.
 */
if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) main()
