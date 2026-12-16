/**
 * The portal's API.
 *
 * Phase 1 scope: sign in, sign out, "who am I", and one placeholder route per role so
 * the role gates can be proved end to end. The ordering routes arrive in Phase 3.
 *
 * The browser never talks to Mintsoft. It talks to this, and this talks to Mintsoft —
 * which is what keeps the warehouse credentials on the server and the approval rule
 * somewhere a GM cannot edit.
 */
import { Hono } from 'hono'
import { APPROVING_ROLES } from './db/types.ts'
import { catalogueForSite, stockStatus } from './db/catalogue.ts'
import {
  addLinesToProduct, createProductFromLines, duplicateSuggestions, MappingError,
  productsWithUnreadableLines, setPrimaryLine, unmapLine, unmappedLines,
} from './db/mapping.ts'
import {
  addToBasket, approvalQueue, approveOrder, cancelOrder, eventsForOrder, linesForOrder,
  mergeApprovedOrders, mergeRequests, openRequestForSite, OrderError, orderById, ordersForSites,
  recentOrdersForSite, rejectOrder, setLineQty, submitRequest,
} from './db/orders.ts'
import { importParLevels, parLevels, parLevelsCsv, reorderInto } from './db/admin.ts'
import { orderedBySite, orderedCsv } from './reports/ordered.ts'
import { readSettings, stockFreshness } from './db/settings.ts'
import { checkApproval, rechargeTotals, type LineToApprove, type MappedSku } from './orders/approval.ts'
import { combinedStockRefusal, mergeIntoWaitingOrder } from './orders/auto-merge.ts'
import { skusByProduct as availableSkusByProduct } from './orders/stock.ts'
import { checkBasket, type BasketLine } from './orders/basket-checks.ts'
import {
  approverEmails, requestApproved, requestRejected, requestSubmitted, sendEmail, type EmailEnv,
} from './email/send.ts'
import { stockOverview, unmappedLineCount } from './db/stock-overview.ts'
import { awaitingSend, sitesWithSeveralAwaitingSend } from './db/orders.ts'
import { MintsoftOrderClient } from './mintsoft/order-client.ts'
import { sendApprovedOrder } from './orders/send.ts'
import { mixedRouteMessage, splitByRoute } from './orders/route.ts'
import { writesEnabled } from './orders/write-gate.ts'
import { lastSuccessfulSyncs } from './sync/runner.ts'
import { budgetState } from './sync/budget.ts'
import {
  ACCEPTED_TYPES, MAX_BYTES, PhotoRejected, deletePhoto, getPhoto, photoStatus, putPhoto,
} from './db/photos.ts'
import {
  PeopleError, createPerson, createSite, listPeople, listSites, updatePerson, updateSite,
} from './db/people.ts'
import { verifyGoogleIdToken, InvalidIdTokenError } from './auth/google.ts'
import {
  buildSessionCookie, clearSessionCookie, sessionTtlSeconds, signSession,
} from './auth/session.ts'
import {
  type AppContext, currentUser, requireRole, requireSiteAccess, requireUser, withRepository,
} from './auth/middleware.ts'

export const createApp = () => {
  const app = new Hono<AppContext>().basePath('/api')

  app.use('*', withRepository)

  /**
   * Everything requires a signed-in user unless it is on this list.
   *
   * Deliberately the opposite way round from opting each route into a guard. With
   * opt-in, a route added later is public until somebody remembers to protect it, and
   * nothing fails to tell you. With opt-out, forgetting means a route returns 401 —
   * annoying, and immediately obvious.
   */
  const PUBLIC_PATHS = new Set(['/api/auth/google', '/api/auth/signout', '/api/config'])

  app.use('*', async (c, next) => {
    if (PUBLIC_PATHS.has(new URL(c.req.url).pathname)) return next()
    return requireUser(c, next)
  })

  /**
   * What the browser needs before anyone has signed in.
   *
   * The Google client id used to be baked in at build time from VITE_GOOGLE_CLIENT_ID,
   * defaulting to an empty string when it was not set. Nothing failed at build, nothing
   * failed at deploy, and the sign-in page rendered a Google button with no client id —
   * so every visitor got "Access blocked: Missing required parameter: client_id" and the
   * only clue was in Google's error page. Served from the environment instead, it cannot
   * be missed by whoever runs the build.
   *
   * An OAuth client id is public by design; it identifies the app, it does not authorise
   * anything. The secret half never leaves the server.
   */
  app.get('/config', (c) => c.json({
    googleClientId: c.env.GOOGLE_CLIENT_ID ?? '',
    /**
     * Whether each required value reached the Worker — names and booleans only, never
     * values. Sign-in broke because a missing configuration value produced a page that
     * looked fine and failed on Google's servers, with nothing on our side to check.
     * This is the thing to look at first when something cannot sign in or send.
     */
    configured: {
      googleClientId: Boolean(c.env.GOOGLE_CLIENT_ID),
      sessionSecret: Boolean(c.env.SESSION_SECRET),
      mintsoftUsername: Boolean(c.env.MINTSOFT_USERNAME),
      mintsoftPassword: Boolean(c.env.MINTSOFT_PASSWORD),
      writesEnabled: writesEnabled(c.env.MINTSOFT_WRITES_ENABLED),
    },
  }))

  // ---- sign in / out -------------------------------------------------------

  /**
   * Exchanges a Google ID token for a session.
   *
   * Two checks, in this order: the token really is a current one Google issued for
   * this app, and the email is on the allow-list and active. Failing either gives the
   * same answer, so the endpoint cannot be used to find out which emails have accounts.
   */
  app.post('/auth/google', async (c) => {
    let idToken: string | undefined
    try {
      idToken = (await c.req.json<{ idToken?: string }>()).idToken
    } catch {
      return c.json({ error: 'bad_request' }, 400)
    }
    if (!idToken) return c.json({ error: 'bad_request' }, 400)

    let identity
    try {
      identity = await verifyGoogleIdToken(idToken, c.env.GOOGLE_CLIENT_ID)
    } catch (err) {
      if (err instanceof InvalidIdTokenError) {
        // The browser deliberately cannot tell a bad token from an unknown account —
        // that would let anyone discover which emails have access. But somebody has to
        // be able to find out, so the reason goes to the Worker log. The reason only:
        // never the token, never the address.
        console.error('sign-in refused: token rejected —', err.message)
        return c.json({ error: 'sign_in_failed' }, 401)
      }
      throw err
    }

    const user = await c.get('repo').findActiveUserByEmail(identity.email)
    // Not on the list, or switched off. Same response as a bad token, on purpose.
    if (!user) {
      console.error('sign-in refused: token was valid, but no active user matched it')
      return c.json({ error: 'sign_in_failed' }, 401)
    }

    const expiresAt = Math.floor(Date.now() / 1000) + sessionTtlSeconds
    const cookie = await signSession({ userId: user.id, expiresAt }, c.env.SESSION_SECRET)
    await c.get('repo').touchLastSeen(user.id, new Date().toISOString().replace(/\.\d+Z$/, 'Z'))

    c.header('Set-Cookie', buildSessionCookie(cookie, sessionTtlSeconds))
    return c.json({ user: { name: user.name, email: user.email, role: user.role } })
  })

  app.post('/auth/signout', (c) => {
    c.header('Set-Cookie', clearSessionCookie())
    return c.json({ ok: true })
  })

  // ---- everything below requires a signed-in, active user ------------------

  // Role and site rules on top of that baseline.
  app.use('/sites/:siteId/*', requireSiteAccess())
  // An administrator can do everything an approver can. The reverse is not true:
  // /admin/* stays closed to approvers.
  app.use('/approvals/*', requireRole(...APPROVING_ROLES))
  app.use('/admin/*', requireRole('admin'))

  /** What the browser uses to decide which screens to draw. */
  app.get('/me', async (c) => {
    const user = c.get('user')
    const sites = await c.get('repo').sitesVisibleTo(user)
    return c.json({
      user: { name: user.name, email: user.email, role: user.role },
      sites: sites.map((s) => ({
        id: s.id, code: s.code, name: s.name, type: s.type,
        // Franchise sites are recharged at the franchise price. Our own sites see the
        // site price but are not recharged.
        recharge: s.recharge === 1,
      })),
    })
  })

  app.get('/sites', async (c) =>
    c.json({ sites: await c.get('repo').sitesVisibleTo(c.get('user')) }))

  // ---- catalogue (GM) ------------------------------------------------------

  app.get('/sites/:siteId/catalogue', async (c) => {
    const siteId = Number(c.req.param('siteId'))
    const site = await c.env.DB
      .prepare(`SELECT id, code, name, recharge FROM sites WHERE id = ? AND active = 1`)
      .bind(siteId)
      .first<{ id: number; code: string; name: string; recharge: number }>()
    if (!site) return c.json({ error: 'not_found' }, 404)

    const settings = await readSettings(c.env.DB)
    const items = await catalogueForSite(c.env.DB, siteId, settings.availableFormula, {
      // Prices are a property of the site, not of who is asking.
      showPrices: site.recharge === 1,
    })

    /**
     * Expansion stock — chairs, tables, signage for opening a new restaurant — is a
     * fifth of the catalogue and none of a restaurant's business. It is hidden from
     * the ordering catalogue unless asked for (`?include=expansion`), which the
     * screen only offers to approvers and admins. A GM's request for it is refused,
     * so the menu and the rule agree.
     */
    const wantsExpansion = c.req.query('include') === 'expansion' && c.get('user').role !== 'gm'
    const ordering = wantsExpansion ? items : items.filter((item) => item.stockType !== 'expansion')

    // What is already on the open request, per product, so a card can say "6 already
    // in this request" and a second tap after an interruption is not a silent double.
    const open = await openRequestForSite(c.env.DB, siteId)
    const inRequest = new Map<number, number>()
    if (open) {
      for (const line of await linesForOrder(c.env.DB, open.id)) {
        inRequest.set(line.productId, line.qtyRequested)
      }
    }

    return c.json({
      site: { id: site.id, code: site.code, name: site.name, recharge: site.recharge === 1 },
      // The banner the brief asks for: every figure is shown with its age, and stale
      // data is called stale rather than presented as current.
      freshness: await stockFreshness(c.env.DB),
      hiddenExpansion: items.length - ordering.length,
      products: ordering.map((item) => ({
        ...item, status: stockStatus(item), qtyInRequest: inRequest.get(item.productId) ?? 0,
      })),
    })
  })

  // ---- basket and requests (GM) --------------------------------------------

  /** Everything a basket screen needs: the open request, its lines, and the checks. */
  app.get('/sites/:siteId/request', async (c) => {
    const siteId = Number(c.req.param('siteId'))
    const settings = await readSettings(c.env.DB)
    const open = await openRequestForSite(c.env.DB, siteId)
    if (!open) return c.json({ request: null, lines: [], checks: [] })

    const site = await c.env.DB
      .prepare(`SELECT name, recharge, min_days_between_orders FROM sites WHERE id = ?`)
      .bind(siteId).first<{ name: string; recharge: number; min_days_between_orders: number | null }>()

    const lines = await linesForOrder(c.env.DB, open.id)
    const catalogue = await catalogueForSite(c.env.DB, siteId, settings.availableFormula, {
      showPrices: site?.recharge === 1,
    })

    const last = await c.env.DB
      .prepare(
        `SELECT MAX(approved_at) AS at FROM orders
          WHERE site_id = ? AND status IN ('approved', 'posted', 'despatched')`,
      ).bind(siteId).first<{ at: string | null }>()

    const basketLines: BasketLine[] = lines.map((l) => {
      const product = catalogue.find((p) => p.productId === l.productId)
      return {
        productId: l.productId, productName: l.productName, qty: l.qtyRequested,
        available: product?.available ?? null,
        parLevel: product?.parLevel ?? null,
        maxPerOrder: product?.maxPerOrder ?? null,
        qtyAlreadyInOpenRequest: null,
      }
    })

    return c.json({
      request: open,
      lines: lines.map((l) => ({
        ...l,
        available: catalogue.find((p) => p.productId === l.productId)?.available ?? null,
        rechargeUnitPrice: site?.recharge === 1
          ? catalogue.find((p) => p.productId === l.productId)?.rechargeUnitPrice ?? null
          : null,
        // What this site pays per item, franchise or not, for the basket to show.
        unitPrice: catalogue.find((p) => p.productId === l.productId)?.unitPrice ?? null,
      })),
      recharge: site?.recharge === 1,
      checks: checkBasket(basketLines, {
        siteName: site?.name ?? 'This site',
        lastOrderAt: last?.at ?? null,
        minDaysBetweenOrders: site?.min_days_between_orders ?? settings.defaultMinDaysBetweenOrders,
        earlyOrderReason: open.earlyOrderReason,
        now: new Date(),
      }),
    })
  })

  app.post('/sites/:siteId/request/lines', async (c) => {
    try {
      const siteId = Number(c.req.param('siteId'))
      const { productId, qty } = await c.req.json<{ productId: number; qty: number }>()
      const settings = await readSettings(c.env.DB)
      const catalogue = await catalogueForSite(c.env.DB, siteId, settings.availableFormula, { showPrices: false })
      const available = catalogue.find((p) => p.productId === productId)?.available ?? null
      const order = await addToBasket(c.env.DB, {
        siteId, productId, qty, actor: currentUser(c).email, availableNow: available,
      })
      return c.json({ request: order })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  app.post('/sites/:siteId/request/lines/:productId', async (c) => {
    try {
      const { qty } = await c.req.json<{ qty: number }>()
      const open = await openRequestForSite(c.env.DB, Number(c.req.param('siteId')))
      if (!open) return c.json({ error: 'no_open_request' }, 404)
      await setLineQty(c.env.DB, {
        orderId: open.id, productId: Number(c.req.param('productId')), qty, actor: currentUser(c).email,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  app.post('/sites/:siteId/request/submit', async (c) => {
    try {
      const body = await c.req.json<{
        requesterName: string; requiredDate?: string | null; notes?: string | null
        earlyOrderReason?: string | null
      }>()
      const siteId = Number(c.req.param('siteId'))
      const open = await openRequestForSite(c.env.DB, siteId)
      if (!open) return c.json({ error: 'no_open_request' }, 404)

      await submitRequest(c.env.DB, {
        orderId: open.id, requesterName: body.requesterName,
        requiredDate: body.requiredDate ?? null, notes: body.notes ?? null,
        earlyOrderReason: body.earlyOrderReason ?? null, actor: currentUser(c).email,
      })

      // Best effort: the request is submitted whether or not the email goes.
      const lines = await linesForOrder(c.env.DB, open.id)
      const to = await approverEmails(c.env.DB as never)
      const mail = requestSubmitted(c.env as EmailEnv, {
        orderNumber: open.orderNumber, siteName: open.siteName,
        requesterName: body.requesterName, lineCount: lines.length,
        earlyOrderReason: body.earlyOrderReason ?? null,
      })
      const emailed = await sendEmail(c.env as EmailEnv, { ...mail, to })

      return c.json({ ok: true, orderNumber: open.orderNumber, emailed })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  /** A GM's own orders, across the sites they cover. */
  app.get('/my-orders', async (c) => {
    const user = currentUser(c)
    const siteIds = user.role === 'gm'
      ? user.siteIds
      : (await c.get('repo').sitesVisibleTo(user)).map((s) => s.id)
    return c.json({ orders: await ordersForSites(c.env.DB, siteIds) })
  })

  app.get('/orders/:orderId', async (c) => {
    const order = await orderById(c.env.DB, Number(c.req.param('orderId')))
    if (!order) return c.json({ error: 'not_found' }, 404)
    const user = currentUser(c)
    // A GM may only read their own sites' orders.
    if (user.role === 'gm' && !user.siteIds.includes(order.siteId)) {
      return c.json({ error: 'not_found' }, 404)
    }
    return c.json({
      order,
      lines: await linesForOrder(c.env.DB, order.id),
      events: await eventsForOrder(c.env.DB, order.id),
    })
  })

  /** Starts a new request from a past one, copying the quantities that were approved. */
  /**
   * Note the guard inside: hiding the button is not enough, because a GM on a screen
   * loaded before the merge still has one.
   */
  app.post('/orders/:orderId/reorder', async (c) => {
    try {
      const user = currentUser(c)
      const order = await orderById(c.env.DB, Number(c.req.param('orderId')))
      if (!order) return c.json({ error: 'not_found' }, 404)
      if (user.role === 'gm' && !user.siteIds.includes(order.siteId)) {
        return c.json({ error: 'not_found' }, 404)
      }

      /**
       * Never from an order that was folded into another.
       *
       * It reads 'cancelled', so without this it looks like any other cancelled order to
       * re-order from — but its stock is already coming on the order named here, and
       * re-requesting it is how a site ends up with twice what it asked for. The screen
       * hides the button; this is for the screen that was loaded before the merge.
       */
      if (order.mergedIntoOrderNumber) {
        return c.json({
          error: `That request was combined into ${order.mergedIntoOrderNumber}, so its stock is `
            + 'already on its way. Ordering it again would bring twice as much.',
        }, 400)
      }

      const lines = await reorderInto(c.env.DB, { fromOrderId: order.id, siteId: order.siteId })
      if (lines.length === 0) {
        return c.json({ error: 'Nothing on that order can be ordered again.' }, 400)
      }

      const settings = await readSettings(c.env.DB)
      const catalogue = await catalogueForSite(c.env.DB, order.siteId, settings.availableFormula, { showPrices: false })

      /**
       * The whole set is checked before a single line is written.
       *
       * addToBasket refuses a mixed basket per line, so re-ordering a set that spans two
       * warehouses -- or adding one into a draft that already holds the other -- used to
       * throw partway through the loop, leaving some lines added and the rest not. The GM
       * saw an error, pressed Re-order again, and the lines that HAD gone through were
       * added a second time. Refusing up front writes nothing and says why.
       */
      const draftLines = await c.env.DB
        .prepare(
          `SELECT p.name AS product_name, p.supply_route
             FROM orders o
             JOIN order_lines ol ON ol.order_id = o.id
             JOIN products p ON p.id = ol.product_id
            WHERE o.site_id = ? AND o.status = 'draft'`,
        )
        .bind(order.siteId)
        .all<{ product_name: string; supply_route: 'mercium' | 'email' | null }>()

      const wanted = lines.map((l) => {
        const p = catalogue.find((c2) => c2.productId === l.productId)
        return { productName: p?.name ?? `Product ${l.productId}`, supplyRoute: p?.supplyRoute ?? null }
      })
      const reorderSplit = splitByRoute([
        ...(draftLines.results ?? []).map((r) => ({
          productName: r.product_name, supplyRoute: r.supply_route,
        })),
        ...wanted,
      ])
      if (reorderSplit.route === null) {
        return c.json({ error: mixedRouteMessage(reorderSplit, { inBasket: true }) }, 400)
      }

      let request
      for (const line of lines) {
        request = await addToBasket(c.env.DB, {
          siteId: order.siteId, productId: line.productId, qty: line.qty,
          actor: user.email,
          availableNow: catalogue.find((p) => p.productId === line.productId)?.available ?? null,
        })
      }
      return c.json({ request, added: lines.length })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  app.post('/orders/:orderId/cancel', async (c) => {
    try {
      const orderId = Number(c.req.param('orderId'))
      const order = await orderById(c.env.DB, orderId)
      if (!order) return c.json({ error: 'not_found' }, 404)
      const user = currentUser(c)
      if (user.role === 'gm' && !user.siteIds.includes(order.siteId)) {
        return c.json({ error: 'not_found' }, 404)
      }
      const body = await c.req.json<{ reason?: string }>().catch(() => ({ reason: undefined }))
      await cancelOrder(c.env.DB, { orderId, actor: user.email, reason: body.reason ?? null })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  // ---- approval queue (approver) -------------------------------------------

  app.get('/approvals/queue', async (c) => {
    const settings = await readSettings(c.env.DB)
    const queue = await approvalQueue(c.env.DB)

    const requests = await Promise.all(queue.map(async (order) => {
      const lines = await linesForOrder(c.env.DB, order.id)
      const catalogue = await catalogueForSite(c.env.DB, order.siteId, settings.availableFormula, {
        showPrices: order.recharge,
      })
      const recent = await recentOrdersForSite(c.env.DB, order.siteId, 3)

      // What other sites have asked for and not yet had signed off. Mintsoft cannot
      // see this, so the approver is the only one who can.
      const { results: otherDemand } = await c.env.DB
        .prepare(
          `SELECT ol.product_id, SUM(ol.qty_requested) AS qty
             FROM order_lines ol JOIN orders o ON o.id = ol.order_id
            WHERE o.status = 'submitted' AND o.id != ?
            GROUP BY ol.product_id`,
        ).bind(order.id).all<{ product_id: number; qty: number }>()

      const lastApproved = recent.find((r) => r.approvedAt)?.approvedAt ?? null
      return {
        order,
        lines: lines.map((l) => {
          const product = catalogue.find((p) => p.productId === l.productId)
          return {
            ...l,
            available: product?.available ?? null,
            availableBasis: product?.availableBasis ?? '',
            rechargeUnitPrice: order.recharge ? product?.rechargeUnitPrice ?? null : null,
            otherSitesPending: (otherDemand ?? []).find((d) => d.product_id === l.productId)?.qty ?? 0,
          }
        }),
        recentOrders: recent,
        daysSinceLastOrder: lastApproved
          ? Math.floor((Date.now() - new Date(lastApproved).getTime()) / 86_400_000)
          : null,
        // Same site AND same warehouse. mergeRequests refuses a cross-warehouse merge,
        // but offering one and then refusing it wastes an approver's time on a button
        // that was never going to work.
        mergeCandidates: queue
          .filter((o) => o.siteId === order.siteId && o.id !== order.id
            && o.supplyRoute === order.supplyRoute)
          .map((o) => ({ id: o.id, orderNumber: o.orderNumber })),
      }
    }))

    return c.json({ requests, settings: { merciumOrderFee: settings.merciumOrderFee } })
  })

  app.post('/approvals/:orderId/approve', async (c) => {
    try {
      const orderId = Number(c.req.param('orderId'))
      const user = currentUser(c)
      const body = await c.req.json<{ lines: { productId: number; qtyApproved: number }[] }>()

      const order = await orderById(c.env.DB, orderId)
      if (!order) return c.json({ error: 'not_found' }, 404)

      const settings = await readSettings(c.env.DB)
      const catalogue = await catalogueForSite(c.env.DB, order.siteId, settings.availableFormula, {
        showPrices: order.recharge,
      })

      const skusByProduct = await availableSkusByProduct(c.env.DB)

      /**
       * Each line's route, from the order's own lines.
       *
       * The catalogue holds active products only, so a product deactivated after the
       * request was submitted drops out of it -- and a line whose route came back
       * undefined would default to Mercium, be refused as unmapped, and (worse) slip past
       * the mixed-route guard.
       */
      const orderLineRoutes = new Map(
        (await linesForOrder(c.env.DB, orderId)).map((l) => [l.productId, l.supplyRoute]),
      )

      const toApprove: LineToApprove[] = body.lines.map((l) => {
        const product = catalogue.find((p) => p.productId === l.productId)
        return {
          productId: l.productId,
          productName: product?.name ?? 'Unknown',
          qtyApproved: l.qtyApproved,
          skus: skusByProduct.get(l.productId) ?? [],
          rechargeUnitPrice: product?.rechargeUnitPrice ?? null,
          /**
           * Without this, no other-store order could be approved at all.
           *
           * allocateLine reads the route first and returns 'offline' for stock Mercium
           * does not hold. Omitting it here made every such line default to 'mercium',
           * fall through to the mapped-lines test, and refuse with "is not mapped to any
           * warehouse line, so it cannot be ordered" -- a true sentence about Mintsoft
           * and a wrong conclusion, since nothing is ever going to map it.
           */
          supplyRoute: orderLineRoutes.get(l.productId) ?? product?.supplyRoute ?? null,
        }
      })

      /**
       * Mercium's per-order fee, and only Mercium's.
       *
       * mercium_order_fee is what Mercium charge to raise and pick an order. An
       * other-store order never reaches them, so charging it -- to a franchise, on an
       * invoice -- would be billing for work nobody did. The fee is the whole reason the
       * portal consolidates orders at all, which makes it easy to forget that the
       * consolidation and the fee both stop at the warehouse boundary.
       *
       * The route is taken from the order's OWN lines rather than from `toApprove`'s
       * catalogue lookups: catalogueForSite returns active products only, so a product
       * deactivated between submit and sign-off would read as having no route, default to
       * Mercium, and defeat both this and the mixed-route guard.
       */
      const orderRoute = splitByRoute([...orderLineRoutes].map(([productId, supplyRoute]) => ({
        productName: String(productId), supplyRoute,
      }))).route
      const orderFee = orderRoute === 'email' ? 0 : settings.merciumOrderFee

      const rechargeContext = {
        recharge: order.recharge,
        orderFee,
        passOrderFeeToFranchise: settings.passOrderFeeToFranchise,
      }

      // The stock re-check the brief requires, against live figures rather than
      // whatever was on screen when the GM submitted.
      const check = checkApproval(toApprove, rechargeContext)
      if (!check.ok) return c.json({ error: 'cannot_approve', problems: check.problems }, 409)

      const totals = rechargeTotals(toApprove, rechargeContext)

      await approveOrder(c.env.DB, {
        orderId, actor: user.email, actorRole: user.role,
        lines: toApprove.map((l) => ({
          productId: l.productId, qtyApproved: l.qtyApproved,
          rechargeUnitPrice: l.rechargeUnitPrice,
          availableAtApproval: catalogue.find((p) => p.productId === l.productId)?.available ?? null,
        })),
        rechargeTotal: totals?.total ?? null,
        orderFee: totals?.orderFee ?? null,
      })

      // Whether the approver changed any quantity, so the email can say so.
      const requested = await linesForOrder(c.env.DB, orderId)
      const changed = body.lines.some((l) => {
        const before = requested.find((r) => r.productId === l.productId)
        return before !== undefined && before.qtyRequested !== l.qtyApproved
      })

      /**
       * Signed off, so now join it to anything already waiting for this site.
       *
       * After the approval, never instead of it: a guard refusing to combine is a normal
       * outcome and must leave a perfectly good signed-off order alone.
       */
      const autoMerge = await mergeIntoWaitingOrder(c.env.DB, {
        orderId, actor: user.email, actorRole: user.role,
        merciumOrderFee: settings.merciumOrderFee,
        passOrderFeeToFranchise: settings.passOrderFeeToFranchise,
      })

      const mail = requestApproved(c.env as EmailEnv, {
        orderNumber: order.orderNumber, siteName: order.siteName, changed,
        // The number the stock is actually coming on, which is not this one if the two
        // were just combined.
        combinedInto: autoMerge.kind === 'merged' ? autoMerge.into : null,
      })
      const { results: siteUsers } = await c.env.DB
        .prepare(
          `SELECT u.email FROM users u JOIN user_sites us ON us.user_id = u.id
            WHERE us.site_id = ? AND u.active = 1`,
        ).bind(order.siteId).all<{ email: string }>()
      const emailed = await sendEmail(c.env as EmailEnv, {
        ...mail, to: (siteUsers ?? []).map((u) => u.email),
      })

      // `warnings` is what the approver went ahead in spite of -- an unpriced line on a
      // recharge order -- echoed back so the screen can repeat it after the fact rather
      // than only before the click.
      return c.json({
        ok: true, splits: check.splits, warnings: check.warnings,
        recharge: totals, emailed, autoMerge,
      })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  app.post('/approvals/:orderId/reject', async (c) => {
    try {
      const orderId = Number(c.req.param('orderId'))
      const user = currentUser(c)
      const { reason } = await c.req.json<{ reason: string }>()
      const order = await orderById(c.env.DB, orderId)
      if (!order) return c.json({ error: 'not_found' }, 404)

      await rejectOrder(c.env.DB, { orderId, actor: user.email, actorRole: user.role, reason })

      const { results: siteUsers } = await c.env.DB
        .prepare(
          `SELECT u.email FROM users u JOIN user_sites us ON us.user_id = u.id
            WHERE us.site_id = ? AND u.active = 1`,
        ).bind(order.siteId).all<{ email: string }>()
      const emailed = await sendEmail(c.env as EmailEnv, {
        ...requestRejected(c.env as EmailEnv, {
          orderNumber: order.orderNumber, siteName: order.siteName, reason,
        }),
        to: (siteUsers ?? []).map((u) => u.email),
      })

      return c.json({ ok: true, emailed })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  /**
   * Sends an approved order to Mercium.
   *
   * Separate from approving on purpose. Approving is a judgement; sending is an action
   * against someone else's system, and the two failing for different reasons should be
   * visible as different things. It is also the only route in the portal that can cause
   * a write to Mintsoft, and it does nothing on its own — sendApprovedOrder consults
   * the write gate, which needs the flag AND an approver's sign-off.
   */
  /** Approved orders with nowhere else to appear, so they can actually be sent. */
  app.get('/approvals/awaiting-send', async (c) =>
    c.json({
      orders: await awaitingSend(c.env.DB),
      // Sites with more than one waiting. Mercium charges and delivers per order, so
      // this is the set worth doing something about before anything is sent.
      doubledUp: await sitesWithSeveralAwaitingSend(c.env.DB),
    }))

  app.post('/approvals/:orderId/send', async (c) => {
    const user = currentUser(c)

    /**
     * Built when the credentials are there, null when they are not, rather than refusing
     * the whole route.
     *
     * This used to answer 503 for any missing Mintsoft credential. That was right while
     * Mercium was the only warehouse; now an order for the other store needs no Mintsoft
     * at all, and a blanket refusal here would make it unsendable for want of a
     * credential it never uses. sendApprovedOrder refuses by route instead.
     */
    const client = c.env.MINTSOFT_USERNAME && c.env.MINTSOFT_PASSWORD
      ? new MintsoftOrderClient({
        username: c.env.MINTSOFT_USERNAME,
        password: c.env.MINTSOFT_PASSWORD,
        throttleMs: 250,
      })
      : null

    const result = await sendApprovedOrder(c.env.DB, client, {
      orderId: Number(c.req.param('orderId')),
      actor: user.email,
      writesEnabled: writesEnabled(c.env.MINTSOFT_WRITES_ENABLED),
      clientId: c.env.MINTSOFT_CLIENT_ID ? Number(c.env.MINTSOFT_CLIENT_ID) : null,
      warehouseId: c.env.MINTSOFT_WAREHOUSE_ID ? Number(c.env.MINTSOFT_WAREHOUSE_ID) : null,
      emailEnv: c.env,
    })

    // A configuration fault is the portal's problem, not this order's, so it answers 503
    // in the shape the rest of the API uses for "the server cannot do this at all".
    if (result.status === 'not_configured') return c.json({ error: result.message }, 503)

    // 'uncertain' is not a failure and must not read like one: the order may exist, and
    // the client should be told to look rather than to try again.
    const status = result.ok ? 200 : result.status === 'uncertain' ? 202 : 409
    return c.json(result, status)
  })

  app.post('/approvals/:orderId/merge/:mergeId', async (c) => {
    try {
      const user = currentUser(c)
      await mergeRequests(c.env.DB, {
        keepId: Number(c.req.param('orderId')), mergeId: Number(c.req.param('mergeId')),
        actor: user.email, actorRole: user.role,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  /**
   * Folds one signed-off order into another for the same site, so one van comes.
   *
   * Separate from /merge above because that one works on requests waiting for sign-off
   * and this one works on orders already signed off — different columns, and a claim to
   * take so it cannot race a send.
   */
  app.post('/approvals/:orderId/merge-approved/:mergeId', async (c) => {
    try {
      const user = currentUser(c)
      const settings = await readSettings(c.env.DB)
      const keepId = Number(c.req.param('orderId'))
      const keep = await orderById(c.env.DB, keepId)
      if (!keep) return c.json({ error: 'That order no longer exists.' }, 400)

      const merged = await mergeApprovedOrders(c.env.DB, {
        keepId, mergeId: Number(c.req.param('mergeId')),
        actor: user.email, actorRole: user.role,
        /**
         * One fee, not two -- which for a franchise site is the whole saving.
         *
         * The fee is the one already snapshotted on the surviving order, not today's
         * setting. Prices on this system are fixed at sign-off and never re-read live, so
         * a merge must not be the one place a franchise invoice moves because somebody
         * changed a number in settings last week. Goods are priced from the lines' own
         * stored recharge_unit_price for the same reason.
         */
        recomputeTotals: (combined) => {
          const totals = rechargeTotals(combined, {
            recharge: keep.recharge,
            orderFee: keep.orderFee ?? settings.merciumOrderFee,
            passOrderFeeToFranchise: keep.orderFee !== null || settings.passOrderFeeToFranchise,
          })
          return { total: totals?.total ?? null, orderFee: totals?.orderFee ?? null }
        },
        // The same check the automatic merge runs. Two orders each signed off against the
        // same unreserved stock can want more than exists; refusing leaves two sendable
        // orders rather than making one that cannot go.
        checkCombined: (combined) => combinedStockRefusal(c.env.DB, combined),
      })
      return c.json({ ok: true, merged })
    } catch (err) {
      if (err instanceof OrderError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  // ---- stock overview (approver) -------------------------------------------

  app.get('/approvals/stock', async (c) => {
    const settings = await readSettings(c.env.DB)
    return c.json({
      freshness: await stockFreshness(c.env.DB),
      unmappedMintsoftLines: await unmappedLineCount(c.env.DB),
      products: await stockOverview(c.env.DB, settings.availableFormula),
    })
  })

  // ---- catalogue mapping (admin) -------------------------------------------

  app.get('/admin/mapping/suggestions', async (c) =>
    c.json({ suggestions: await duplicateSuggestions(c.env.DB) }))

  app.get('/admin/mapping/unmapped', async (c) =>
    c.json({ lines: await unmappedLines(c.env.DB) }))

  // Products already mapped to a line Mintsoft has no stock record for. Warning on new
  // mappings does nothing about the ones that are already like that, and those are the
  // ones costing orders today.
  app.get('/admin/mapping/stock-gaps', async (c) =>
    c.json({ products: await productsWithUnreadableLines(c.env.DB) }))

  app.post('/admin/mapping/products', async (c) => {
    try {
      const body = await c.req.json<{
        name: string; category?: string | null; stockType: 'internal' | 'expansion'
        packSize?: number | null; unit?: string | null; rechargeUnitPrice?: number | null
        mintsoftProductIds: number[]; primaryMintsoftProductId: number
      }>()
      const { productId, warning } = await createProductFromLines(c.env.DB, body)
      // The warning is not an error: the product was created. It says what mapping a line
      // Mintsoft has no stock record for will do to the figure GMs see.
      return c.json({ productId, warning }, 201)
    } catch (err) {
      // Mapping errors are for a human to act on, so their message is the useful part.
      if (err instanceof MappingError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  app.post('/admin/mapping/products/:productId/lines', async (c) => {
    try {
      const { mintsoftProductIds } = await c.req.json<{ mintsoftProductIds: number[] }>()
      const { lines, warning } = await addLinesToProduct(
        c.env.DB, Number(c.req.param('productId')), mintsoftProductIds,
      )
      return c.json({ added: lines, warning })
    } catch (err) {
      if (err instanceof MappingError) return c.json({ error: err.message }, 400)
      if (err instanceof SyntaxError) return c.json({ error: 'bad_request' }, 400)
      throw err
    }
  })

  app.post('/admin/mapping/products/:productId/primary/:mintsoftProductId', async (c) => {
    try {
      await setPrimaryLine(
        c.env.DB, Number(c.req.param('productId')), Number(c.req.param('mintsoftProductId')),
      )
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof MappingError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  app.delete('/admin/mapping/lines/:mintsoftProductId', async (c) => {
    try {
      await unmapLine(c.env.DB, Number(c.req.param('mintsoftProductId')))
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof MappingError) return c.json({ error: err.message }, 400)
      throw err
    }
  })

  // ---- par levels and limits (admin) ---------------------------------------

  app.get('/admin/par-levels', async (c) => c.json({ rows: await parLevels(c.env.DB) }))

  app.get('/admin/par-levels.csv', async (c) => {
    const csv = parLevelsCsv(await parLevels(c.env.DB))
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="par-levels.csv"',
      },
    })
  })

  app.post('/admin/par-levels', async (c) => {
    const csv = await c.req.text()
    if (!csv.trim()) return c.json({ error: 'Nothing was uploaded.' }, 400)
    const result = await importParLevels(c.env.DB, csv)
    // 422 rather than 400: the request was fine, the contents were not, and the
    // problems list is the useful part.
    return c.json(result, result.problems.length ? 422 : 200)
  })

  // ---- what each site has ordered (admin) ----------------------------------

  app.get('/admin/ordered/:month', async (c) => {
    try {
      return c.json(await orderedBySite(c.env.DB, c.req.param('month')))
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'bad_request' }, 400)
    }
  })

  // A path segment rather than a file extension: ':month.csv' would make Hono name the
  // parameter 'month.csv', and the handler would read undefined.
  app.get('/admin/ordered/:month/csv', async (c) => {
    const month = c.req.param('month')
    try {
      const csv = orderedCsv(await orderedBySite(c.env.DB, month))
      return new Response(csv, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="ordered-${month}.csv"`,
        },
      })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'bad_request' }, 400)
    }
  })

  // ---- sync health (admin) -------------------------------------------------

  app.get('/admin/sync', async (c) => {
    const { results } = await c.env.DB
      .prepare(
        `SELECT job, started_at, finished_at, status, rows_written, detail
           FROM sync_runs ORDER BY started_at DESC LIMIT 50`,
      )
      .all()
    return c.json({
      lastSuccess: await lastSuccessfulSyncs(c.env.DB),
      freshness: await stockFreshness(c.env.DB),
      // What the jobs have spent today. Shown because the day the allowance ran out,
      // there was nothing anywhere to look at: the first sign was a person being told
      // their account could not sign in.
      budget: await budgetState(c.env.DB),
      recent: results ?? [],
    })
  })

  app.get('/admin/settings', async (c) => {
    const row = await c.env.DB
      .prepare(`SELECT mercium_order_fee, default_min_days_between_orders,
                       pass_order_fee_to_franchise, available_formula
                  FROM settings WHERE id = 1`)
      .first()
    return c.json({ settings: row })
  })

  // ---- product photos ------------------------------------------------------

  /**
   * Serves a photo to anyone signed in, because every GM's catalogue needs it. Only
   * uploading is restricted.
   *
   * Immutable with a long max-age: the URL is per product and the ETag is content-
   * addressed, so a replaced photo arrives with a new tag and the old copy can never be
   * served from a cache that has moved on.
   */
  app.get('/photos/:productId', async (c) => {
    const productId = Number(c.req.param('productId'))
    if (!Number.isInteger(productId)) return c.json({ error: 'not_found' }, 404)

    const photo = await getPhoto(c.env.DB, productId)
    if (!photo) return c.json({ error: 'not_found' }, 404)

    // Saves re-sending 60KB to a phone on restaurant wifi that already has it.
    if (c.req.header('If-None-Match') === photo.etag) {
      return new Response(null, { status: 304, headers: { ETag: photo.etag } })
    }

    return new Response(photo.bytes as unknown as BodyInit, {
      headers: {
        'Content-Type': photo.contentType,
        'Content-Length': String(photo.bytes.byteLength),
        ETag: photo.etag,
        'Cache-Control': 'private, max-age=86400',
      },
    })
  })

  /** The working list: every active product and whether it has a photo yet. */
  app.get('/admin/photos', async (c) => c.json({ rows: await photoStatus(c.env.DB) }))

  /**
   * Takes the raw image as the request body rather than multipart, because the browser
   * has already resized it to a Blob and there is nothing else to send.
   */
  app.put('/admin/photos/:productId', async (c) => {
    const productId = Number(c.req.param('productId'))
    if (!Number.isInteger(productId)) return c.json({ error: 'bad_request' }, 400)

    const product = await c.env.DB
      .prepare(`SELECT id FROM products WHERE id = ?`)
      .bind(productId)
      .first<{ id: number }>()
    if (!product) return c.json({ error: 'not_found' }, 404)

    const contentType = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
    const bytes = new Uint8Array(await c.req.arrayBuffer())

    try {
      const stored = await putPhoto(c.env.DB, productId, bytes, contentType, c.get('user').id)
      return c.json({ ok: true, byteSize: bytes.byteLength, etag: stored.etag })
    } catch (err) {
      if (err instanceof PhotoRejected) {
        return c.json({ error: err.message, reason: err.reason, accepted: ACCEPTED_TYPES, maxBytes: MAX_BYTES }, 400)
      }
      throw err
    }
  })

  app.delete('/admin/photos/:productId', async (c) => {
    const productId = Number(c.req.param('productId'))
    if (!Number.isInteger(productId)) return c.json({ error: 'bad_request' }, 400)
    const removed = await deletePhoto(c.env.DB, productId)
    return removed ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)
  })

  // ---- sites and people (admin) --------------------------------------------

  app.get('/admin/people', async (c) => c.json({
    sites: await listSites(c.env.DB),
    people: await listPeople(c.env.DB),
  }))

  /** Turns a PeopleError into a 400 naming the field, and lets anything else surface. */
  const people = async (c: { json: (b: unknown, s?: 200 | 400) => Response }, run: () => Promise<unknown>) => {
    try {
      const result = await run()
      return c.json({ ok: true, ...(result as object ?? {}) })
    } catch (err) {
      if (err instanceof PeopleError) return c.json({ error: err.message, field: err.field }, 400)
      throw err
    }
  }

  app.post('/admin/sites', async (c) =>
    people(c, async () => ({ id: await createSite(c.env.DB, await c.req.json()) })))

  app.patch('/admin/sites/:id', async (c) =>
    people(c, async () => { await updateSite(c.env.DB, Number(c.req.param('id')), await c.req.json()) }))

  app.post('/admin/people', async (c) =>
    people(c, async () => ({ id: await createPerson(c.env.DB, await c.req.json()) })))

  app.patch('/admin/people/:id', async (c) =>
    people(c, async () => { await updatePerson(c.env.DB, Number(c.req.param('id')), await c.req.json()) }))

  app.notFound((c) => c.json({ error: 'not_found' }, 404))

  app.onError((err, c) => {
    // Never hand an internal message to the browser; it can name tables or bindings.
    console.error('Unhandled API error:', err instanceof Error ? err.message : 'unknown')
    return c.json({ error: 'server_error' }, 500)
  })

  return app
}
