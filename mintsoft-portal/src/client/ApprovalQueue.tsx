import { useCallback, useEffect, useState } from 'react'
import { money, qty, shortDate, timeAgo } from './format.ts'
import { btnDanger, btnPrimary, btnQuiet, btnSecondary, card, eyebrow, input } from './ui.ts'

/**
 * The queue an approver works through, oldest first.
 *
 * Everything needed to make the decision is on the card: live stock, what other sites
 * have already asked for, how recently this site last ordered, and any reason given for
 * ordering early. The alternative is opening three other screens per request, which
 * means it does not get done.
 */

interface QueueLine {
  productId: number; productName: string; qtyRequested: number
  available: number | null; availableBasis: string
  otherSitesPending: number; rechargeUnitPrice: number | null
  /**
   * Which warehouse holds it. An approver is signing a quantity off against stock, and
   * for this store there is no stock figure by design — so the line has to say that
   * rather than show a dash an approver reads as a sync failure and waits on.
   */
  supplyRoute?: 'mercium' | 'email'
}
interface QueueOrder {
  id: number; orderNumber: string; siteCode: string; siteName: string
  requesterName: string | null; submittedAt: string | null; notes: string | null
  earlyOrderReason: string | null; recharge: boolean
  /**
   * Which warehouse the order as a whole is for, including 'mixed'.
   *
   * An approver needs it before they sign anything off: an other-store order will be
   * emailed rather than sent to Mercium and will never get a tracking number, and a
   * mixed one cannot be sent at all — which is worth knowing at sign-off rather than at
   * the Send button, since a product can change warehouse while an order sits in the
   * queue.
   */
  supplyRoute?: 'mercium' | 'email' | 'mixed'
}
interface QueueItem {
  order: QueueOrder
  lines: QueueLine[]
  recentOrders: { orderNumber: string; approvedAt: string | null }[]
  daysSinceLastOrder: number | null
  mergeCandidates: { id: number; orderNumber: string }[]
}

function RequestCard({ item, onChanged }: {
  item: QueueItem; onChanged: (autoMerge?: AutoMerge) => void
}) {
  /**
   * Pre-fill with what can actually be approved, not what was asked for.
   *
   * The server re-checks stock and refuses to approve more than is free, so defaulting
   * to the requested quantity meant the default action failed: a line with 0 available
   * and 12 requested pre-filled 12, and pressing Approve returned "12 approved but only
   * 0 in stock". The approver still sees "of 12 asked for" beside the box, so nothing
   * is hidden — the difference is that the obvious action now works.
   *
   * An unknown figure is left at the requested quantity. We cannot say it is too many,
   * and silently zeroing a line because a Mintsoft record is missing would quietly drop
   * it from the order.
   */
  const [quantities, setQuantities] = useState<Record<number, number>>(
    Object.fromEntries(item.lines.map((l) => [
      l.productId,
      l.available === null ? l.qtyRequested : Math.min(l.qtyRequested, l.available),
    ])),
  )
  const [rejectReason, setRejectReason] = useState('')
  const [rejecting, setRejecting] = useState(false)
  const [problems, setProblems] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const act = async (path: string, body: unknown) => {
    setBusy(true); setProblems([])
    try {
      const res = await fetch(path, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      if (!res.ok) {
        const payload = await res.json().catch(() => ({})) as { problems?: string[]; error?: string }
        setProblems(payload.problems ?? [payload.error ?? 'That could not be done.'])
        return
      }
      /**
       * Signing off can combine this order with one the site already had waiting, so say
       * so. Automatic is not the same as invisible: the approver has just signed off an
       * order whose number is no longer the one going to Mercium, and they need to know
       * which number is.
       */
      const payload = await res.json().catch(() => ({})) as { autoMerge?: AutoMerge }
      onChanged(payload.autoMerge)
    } finally {
      setBusy(false)
    }
  }

  const rechargeTotal = item.order.recharge
    ? item.lines.reduce((sum, l) => sum + (quantities[l.productId] ?? 0) * (l.rechargeUnitPrice ?? 0), 0)
    : null

  /**
   * Lines going on this invoice at nothing, recomputed as the approver edits quantities.
   *
   * The total above adds an unpriced line in at zero, so on its own it reads like the
   * whole invoice when it is short. The server says the same thing after the fact; this
   * says it before the button is pressed, which is when it is still a choice. Zeroing the
   * quantity clears it, because nothing sent is nothing owed.
   */
  const unpriced = item.order.recharge
    ? item.lines.filter((l) => l.rechargeUnitPrice === null && (quantities[l.productId] ?? 0) > 0)
    : []

  return (
    <li className={card}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-gray-900">
            {item.order.siteCode} · {item.order.siteName}
            {item.order.supplyRoute === 'email' && (
              <span className="ml-2 align-middle rounded border border-indigo-300 bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-900">
                Other store
              </span>
            )}
            {item.order.supplyRoute === 'mixed' && (
              <span className="ml-2 align-middle rounded border border-red-300 bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-900">
                Two warehouses — cannot be sent
              </span>
            )}
          </h3>
          <p className="text-sm text-gray-600">
            {item.order.requesterName ?? 'Unknown'} · {timeAgo(item.order.submittedAt)} · {item.order.orderNumber}
          </p>
        </div>
        {item.order.recharge && (
          <span className="text-xs font-semibold text-purple-900 bg-purple-100 border border-purple-300 rounded px-2 py-1 whitespace-nowrap">
            Recharged
          </span>
        )}
      </div>

      <p className="mt-2 text-sm text-gray-700">
        {item.daysSinceLastOrder === null
          ? 'This site has not ordered before.'
          : `Last order ${item.daysSinceLastOrder} day${item.daysSinceLastOrder === 1 ? '' : 's'} ago.`}
        {item.recentOrders.length > 0 && ` Recent: ${item.recentOrders.map((o) => o.orderNumber).join(', ')}.`}
      </p>

      {item.order.earlyOrderReason && (
        // The reason the GM typed for ordering inside the usual gap. This is the whole
        // point of asking for it.
        <p className="mt-2 text-sm text-amber-900 bg-amber-50 border border-amber-400 rounded p-2">
          <strong>Ordering early:</strong> {item.order.earlyOrderReason}
        </p>
      )}

      {item.order.notes && (
        <p className="mt-2 text-sm text-gray-800 bg-gray-50 border border-gray-300 rounded p-2">
          {item.order.notes}
        </p>
      )}

      <ul className="mt-3 grid gap-3">
        {item.lines.map((line) => (
          <li key={line.productId} className="border-t border-gray-200 pt-3">
            <div className="flex items-start justify-between gap-3">
              <p className="font-medium text-gray-900">{line.productName}</p>
              {line.supplyRoute === 'email' ? (
                <span className="shrink-0 rounded border border-indigo-300 bg-indigo-100 px-2 py-1 text-xs font-semibold text-indigo-900">
                  Other store
                </span>
              ) : (
                <p className="text-sm text-gray-700 whitespace-nowrap">{qty(line.available)} available</p>
              )}
            </div>
            <p className="text-xs text-gray-600">{line.availableBasis}</p>

            <div className="mt-2 flex items-center gap-3 flex-wrap">
              <label htmlFor={`q-${item.order.id}-${line.productId}`} className="text-sm text-gray-800">
                Approve
              </label>
              <input
                id={`q-${item.order.id}-${line.productId}`}
                type="number" min={0} inputMode="numeric"
                value={quantities[line.productId] ?? 0}
                onChange={(e) => setQuantities((q) => ({ ...q, [line.productId]: Number(e.target.value) }))}
                className="w-24 rounded-lg border border-gray-400 px-3 py-2"
              />
              <span className="text-sm text-gray-600">of {line.qtyRequested} asked for</span>
            </div>

            {line.otherSitesPending > 0 && (
              // Mintsoft still reports this stock as free to everyone; the portal is
              // the only thing that knows another site has already asked for it.
              <p className="mt-1 text-sm text-amber-900">
                {line.otherSitesPending} also requested by other sites and not yet signed off.
              </p>
            )}

            {item.order.recharge && (
              <p className="mt-1 text-sm text-purple-900">
                {money(line.rechargeUnitPrice)} each
                {line.rechargeUnitPrice === null && ' — no price set, so this goes on the invoice at £0'}
              </p>
            )}
          </li>
        ))}
      </ul>

      {unpriced.length > 0 && (
        <div role="status" className="mt-3 text-amber-900 bg-amber-50 border border-amber-400 rounded p-3">
          <p className="font-medium">
            {unpriced.length === 1 ? 'One line has' : `${unpriced.length} lines have`} no recharge
            price, so {unpriced.length === 1 ? 'it goes' : 'they go'} on this site&apos;s invoice at
            nothing.
          </p>
          <ul className="mt-1 text-sm">
            {unpriced.map((l) => (
              <li key={l.productId}>
                {l.productName} &mdash; {quantities[l.productId] ?? 0} at no charge
              </li>
            ))}
          </ul>
          <p className="mt-1 text-sm">
            You can approve anyway. To charge for {unpriced.length === 1 ? 'it' : 'them'}, set a
            price first; to send nothing, set the quantity to zero.
          </p>
        </div>
      )}

      {rechargeTotal !== null && (
        <p className="mt-3 text-purple-900 font-medium">
          Recharge total: {money(rechargeTotal)} (before any delivery fee)
          {/* Never the bare number when it is short: an invoice is the worst place to
              discover a total was missing lines. */}
          {unpriced.length > 0 && (
            <span className="text-amber-900">
              {' '}&mdash; short, {unpriced.length}{' '}
              {unpriced.length === 1 ? 'line is' : 'lines are'} unpriced
            </span>
          )}
        </p>
      )}

      {item.mergeCandidates.length > 0 && (
        <div className="mt-3 rounded-lg border border-blue-300 bg-blue-50 p-3">
          <p className="text-blue-900 text-sm">
            This site has another request waiting. Merging them means one delivery fee instead of two.
          </p>
          {item.mergeCandidates.map((candidate) => (
            <button
              key={candidate.id}
              onClick={() => void act(`/api/approvals/${item.order.id}/merge/${candidate.id}`, {})}
              disabled={busy}
              className={`mt-2 ${btnSecondary} text-sm`}
            >
              Merge {candidate.orderNumber} into this one
            </button>
          ))}
        </div>
      )}

      {problems.length > 0 && (
        <ul role="alert" className="mt-3 space-y-1">
          {problems.map((p) => (
            <li key={p} className="text-sm text-red-900 bg-red-50 border border-red-300 rounded p-2">{p}</li>
          ))}
        </ul>
      )}

      <div className="mt-4 flex flex-wrap gap-3">
        <button
          onClick={() => void act(`/api/approvals/${item.order.id}/approve`, {
            lines: item.lines.map((l) => ({ productId: l.productId, qtyApproved: quantities[l.productId] ?? 0 })),
          })}
          disabled={busy}
          className={btnPrimary}
        >
          Approve
        </button>
        <button
          onClick={() => setRejecting((r) => !r)}
          className={btnQuiet}
        >
          Send back
        </button>
      </div>

      {rejecting && (
        <div className="mt-3">
          <label htmlFor={`reject-${item.order.id}`} className="block text-sm font-medium text-gray-800">
            Why, so the site knows what to change
          </label>
          <textarea
            id={`reject-${item.order.id}`} rows={2} value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            className={`mt-1 ${input}`}
          />
          <button
            onClick={() => void act(`/api/approvals/${item.order.id}/reject`, { reason: rejectReason })}
            disabled={busy || !rejectReason.trim()}
            className={`mt-2 ${btnDanger}`}
          >
            Send it back
          </button>
        </div>
      )}
    </li>
  )
}


interface Awaiting {
  id: number; orderNumber: string; siteCode: string; siteName: string
  status: string; requesterName: string | null; approvedAt: string | null
  postError: string | null
  supplyRoute?: 'mercium' | 'email' | 'mixed'
}

/**
 * Sending an approved order to the warehouse that holds it.
 *
 * The one irreversible thing the portal does, so it is its own deliberate action rather
 * than something approving does for you — and the button says which warehouse it is
 * talking to rather than just "Send".
 *
 * Which warehouse matters to the person pressing it, not just to the server. An order
 * for the other store is emailed as a pick list: there will be no Mintsoft order and no
 * tracking, so the button says "Email" and the card says what to expect. An approver who
 * presses "Send to Mercium" and then goes looking for a tracking number that is never
 * coming has been misled by the screen.
 *
 * Every outcome is shown in the server's own words. "Uncertain" especially must not read
 * like a failure: a failure invites pressing it again, and pressing it again is how one
 * order becomes two pallets.
 */
function SendCard({ order, alsoWaiting = 0, onSent }: {
  order: Awaiting; alsoWaiting?: number; onSent: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ tone: 'ok' | 'wait' | 'bad'; message: string } | null>(null)

  const send = async () => {
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`/api/approvals/${order.id}/send`, {
        method: 'POST', credentials: 'same-origin',
      })
      // The send endpoint answers with `message`, but the credential guard and the
      // generic error handler answer with `error`. Reading only one threw away the
      // server's actual reason and showed a status code instead.
      const body = await res.json().catch(() => ({})) as { message?: string; error?: string }
      const tone = res.status === 200 ? 'ok' : res.status === 202 ? 'wait' : 'bad'
      setResult({
        tone,
        message: body.message ?? body.error ?? `The warehouse could not be reached (${res.status}).`,
      })
      if (res.status === 200) onSent()
    } catch {
      // The request itself failed, so whether Mercium got it is unknown. Say that
      // rather than inviting a retry.
      setResult({
        tone: 'wait',
        message: 'The portal lost contact before it heard back. Reload before trying again — '
          + 'the order may already be with Mercium.',
      })
    } finally {
      setBusy(false)
    }
  }

  const TONE = {
    ok: 'bg-green-50 border-green-300 text-green-900',
    wait: 'bg-amber-50 border-amber-400 text-amber-900',
    bad: 'bg-red-50 border-red-300 text-red-900',
  }

  return (
    <li className={card}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-semibold text-gray-900">{order.siteCode} · {order.siteName}</h3>
          <p className="text-sm text-gray-700">
            {order.requesterName ?? 'Unknown'} · {order.orderNumber}
            {order.approvedAt && ` · signed off ${timeAgo(order.approvedAt)}`}
          </p>
        </div>
        <button
          type="button"
          disabled={busy || order.supplyRoute === 'mixed'}
          onClick={() => void send()}
          className={btnSecondary}
        >
          {busy
            ? 'Sending…'
            : order.supplyRoute === 'email' ? 'Email the pick list' : 'Send to Mercium'}
        </button>
      </div>

      {order.supplyRoute === 'email' && (
        <p className="mt-2 text-sm text-indigo-900 bg-indigo-50 border border-indigo-300 rounded p-2">
          This stock is not held at Mercium, so it is not going through Mintsoft. Sending it
          emails the pick list to the team who hold it. There will be no Mintsoft order and
          no tracking number — they confirm directly.
        </p>
      )}

      {order.supplyRoute === 'mixed' && (
        <p className="mt-2 text-sm text-red-900 bg-red-50 border border-red-300 rounded p-2">
          This order mixes stock from two warehouses, which ship separately, so it cannot be
          sent as one order. Nothing here can split it: cancel it and ask the site to send
          two requests, one per warehouse. (It most likely became mixed because a product
          moved warehouse after it was signed off.)
        </p>
      )}

      {alsoWaiting > 0 && (
        <p className="mt-2 text-sm text-gray-900 bg-amber-50 border border-amber-400 rounded p-2">
          This site has {alsoWaiting === 1 ? 'another order' : `${alsoWaiting} more orders`} signed
          off and waiting. Sending this one on its own means a separate fee and a separate
          delivery — combining them first is the card above.
        </p>
      )}

      {order.postError && !result && (
        <p className="mt-2 text-sm border rounded p-2 bg-red-50 border-red-300 text-red-900">
          Last attempt stopped: {order.postError}
        </p>
      )}
      {result && (
        <p
          role={result.tone === 'bad' ? 'alert' : 'status'}
          className={`mt-2 text-sm border rounded p-2 ${TONE[result.tone]}`}
        >
          {result.message}
        </p>
      )}
    </li>
  )
}

export type AutoMerge =
  | { kind: 'nothing_to_join' }
  | { kind: 'merged'; into: string; merged: { linesMoved: number; linesCombined: number } }
  | { kind: 'held_back'; otherOrderNumber: string; reason: string }

interface DoubledUp {
  siteId: number; siteCode: string; siteName: string
  orders: { id: number; orderNumber: string }[]
}

/**
 * A site with more than one order signed off and waiting.
 *
 * Mercium charges per order and delivers per order, so two of them for one restaurant
 * is a fee and a van nobody needed. The oldest keeps its number and the rest fold into
 * it. Offered rather than done quietly: an approver signed each of these off separately,
 * and combining them changes what they signed, so somebody says yes to it.
 */
function CombineCard({ site, onMerged }: { site: DoubledUp; onMerged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const keep = site.orders[0]
  const rest = site.orders.slice(1)
  if (!keep || rest.length === 0) return null

  const combine = async () => {
    setBusy(true); setError(null)
    try {
      // One at a time, into the oldest. Each is a separate claim, so a failure part way
      // leaves the ones already folded in folded in, and says which stopped it.
      for (const other of rest) {
        const res = await fetch(`/api/approvals/${keep.id}/merge-approved/${other.id}`, {
          method: 'POST', credentials: 'same-origin',
        })
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string }
          setError(body.error ?? `${other.orderNumber} could not be combined.`)
          return
        }
      }
      onMerged()
    } catch {
      setError('The portal could not reach the server. Nothing was combined.')
    } finally { setBusy(false) }
  }

  return (
    <li className={`${card} border-maki-orange`}>
      <h3 className="font-semibold text-gray-900">
        {site.siteCode} · {site.siteName} has {site.orders.length} orders waiting
      </h3>
      <p className="mt-1 text-sm text-gray-800">
        Mercium charges a fee per order and delivers per order, so sending these separately
        costs twice. Combining them puts everything on <strong>{keep.orderNumber}</strong>
        {' '}and closes {rest.map((o) => o.orderNumber).join(', ')}. Quantities are added
        together; nothing is dropped.
      </p>
      {error && <p role="alert" className="mt-2 text-sm text-red-900 bg-red-50 border border-red-300 rounded p-2">{error}</p>}
      <button type="button" className={`${btnPrimary} mt-3`} disabled={busy} onClick={() => void combine()}>
        {busy ? 'Combining…' : 'Combine into one order'}
      </button>
    </li>
  )
}

export function ApprovalQueue() {
  const [items, setItems] = useState<QueueItem[] | null>(null)
  const [awaiting, setAwaiting] = useState<Awaiting[]>([])
  const [doubledUp, setDoubledUp] = useState<DoubledUp[]>([])
  /** What the last sign-off did about the site's other waiting order, if anything. */
  const [lastMerge, setLastMerge] = useState<AutoMerge | null>(null)
  const [error, setError] = useState(false)

  const load = useCallback(async () => {
    try {
      const [queue, ready] = await Promise.all([
        fetch('/api/approvals/queue', { credentials: 'same-origin' }),
        fetch('/api/approvals/awaiting-send', { credentials: 'same-origin' }),
      ])
      if (!queue.ok) throw new Error()
      setItems((await queue.json() as { requests: QueueItem[] }).requests)
      // Not fatal: the sign-off half of this screen still works without it.
      if (ready.ok) {
        const body = await ready.json() as { orders: Awaiting[]; doubledUp?: DoubledUp[] }
        setAwaiting(body.orders)
        setDoubledUp(body.doubledUp ?? [])
      }
    } catch {
      setError(true)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  if (error) return <p role="alert" className="text-red-800">The queue could not be loaded.</p>
  if (!items) return <p role="status" className="text-gray-700">Loading the queue…</p>
  return (
    <div className="space-y-4">
      {lastMerge?.kind === 'merged' && (
        <p role="status" className="rounded-xl bg-cherry border border-maki-orange px-3 py-2 text-woodsmoke">
          <strong>Combined with {lastMerge.into}.</strong> This site already had an order signed
          off and waiting, so the two have been put together — one fee and one delivery.{' '}
          <strong>{lastMerge.into}</strong> is the order going to Mercium.
        </p>
      )}
      {lastMerge?.kind === 'held_back' && (
        <p role="status" className="rounded-xl bg-amber-50 border border-amber-400 px-3 py-2 text-gray-900">
          <strong>Signed off, but kept separate from {lastMerge.otherOrderNumber}.</strong>{' '}
          {lastMerge.reason} Both are still waiting to be sent, and can be sent as they are.
        </p>
      )}

      {doubledUp.length > 0 && (
        <section aria-labelledby="doubled-up" className="space-y-2">
          <h2 id="doubled-up" className={eyebrow}>
            {doubledUp.length === 1 ? 'A site has' : `${doubledUp.length} sites have`} more than one order waiting
          </h2>
          <ul className="grid gap-3">
            {doubledUp.map((site) => (
              <CombineCard key={site.siteId} site={site} onMerged={() => void load()} />
            ))}
          </ul>
        </section>
      )}

      {awaiting.length > 0 && (
        <section aria-labelledby="to-send" className="space-y-2">
          <h2 id="to-send" className="text-sm font-semibold uppercase tracking-wide text-gray-600">
            Signed off, not yet sent ({awaiting.length})
          </h2>
          <ul className="grid gap-3">
            {awaiting.map((order) => (
              <SendCard
                key={order.id}
                order={order}
                // Sending this one on its own is still allowed -- a refused merge must
                // not strand it -- but the consequence has to be on the card, not only
                // in the group above it.
                alsoWaiting={doubledUp.find((d) => d.orders.some((o) => o.id === order.id))
                  ? doubledUp.find((d) => d.orders.some((o) => o.id === order.id))!.orders.length - 1
                  : 0}
                onSent={() => void load()}
              />
            ))}
          </ul>
        </section>
      )}

      {items.length === 0 ? (
        <p className="text-gray-700">Nothing waiting for sign-off.</p>
      ) : (
        <>
          <p className="text-sm text-gray-600">
            {items.length} request{items.length === 1 ? '' : 's'} waiting, oldest first.
          </p>
          <ul className="grid gap-3">
            {items.map((item) => (
              <RequestCard
                key={item.order.id}
                item={item}
                onChanged={(autoMerge) => { setLastMerge(autoMerge ?? null); void load() }}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
