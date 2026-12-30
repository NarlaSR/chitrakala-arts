'use strict';
// ARCH-POS-01 (POS-8): a confirmed website order request becomes a sale.
//
// The sale is created already held, in one transaction: the request is locked, the pieces it has reserved stay reserved
// and pass to the sale, further pieces are reserved, and the tax rate is fixed. It is never a draft, so there is no
// cart in which a quoted price could be changed. A US dollar quote is charged exactly as it was given. A request quoted
// in another currency, or not quoted, needs a price from the owner: nothing is converted or repriced by itself.
//
// Completing the sale marks the request fulfilled (repository.js). Cancelling it leaves the request confirmed, with its
// own pieces still reserved.
const { InvError } = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');
const { distribute } = require('../invoicing/allocation');

const MAX_SALE_LINES = 100;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };

// Older rows and older databases have no quote columns: then there is simply no quote.
const quoteOf = (item) => (item.quoted_unit_price === null || item.quoted_unit_price === undefined
  ? null : { currency: item.quoted_currency, unit_price: item.quoted_unit_price });
const usdQuote = (item) => { const q = quoteOf(item); return q && q.currency === 'USD' && toMinor(q.unit_price) > 0 ? toMinor(q.unit_price) : null; };

function createRequestRepository(repo, db) {
  const { pool, transaction, view, isOwner } = repo.core;
  const { rows, first, audit, catalogue, listCents, writeCart, holdIn, once, historicalIn, moveUnits } = repo.cart;

  // A request has at most one live (draft or held) sale. Once that is completed it may have kept a reserved piece for the
  // customer: a follow-on sale then sells that piece, and the earlier sale and its money are not touched.
  const liveSale = (executor, requestId) => first(executor,
    "SELECT id, status, client_request_id FROM sales WHERE order_request_id = $1 AND status IN ('DRAFT', 'OPEN')", [requestId]);
  const lastDoneSale = (executor, requestId) => first(executor,
    "SELECT id, status FROM sales WHERE order_request_id = $1 AND status IN ('COMPLETED', 'REFUNDED') ORDER BY id DESC LIMIT 1", [requestId]);
  // Items still holding a piece reserved for the customer that no sale has taken: what a follow-on sale can sell.
  async function keptItems(executor, requestId, items) {
    const held = items.filter((i) => i.physical_inventory_id);
    if (!held.length) return [];
    const open = new Set((await rows(executor,
      `SELECT u.id FROM physical_inventory u
        WHERE u.id = ANY($1) AND u.status = 'RESERVED'
          AND NOT EXISTS (SELECT 1 FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE l.physical_inventory_id = u.id AND l.active AND s.status <> 'CANCELLED')`,
      [held.map((i) => i.physical_inventory_id)])).map((r) => r.id));
    return held.filter((i) => open.has(i.physical_inventory_id));
  }
  const itemsOf = (executor, requestId, lock = '') => rows(executor, `SELECT * FROM order_request_items WHERE order_request_id = $1 ORDER BY id ${lock}`, [requestId]);

  // ARCH-POS-14: Point of Sale records United States sales only. A request from a connection outside the United States (an
  // India inquiry above all, which was given no price) is never turned into a sale by itself: whoever records it has to
  // state that the sale is being made in the United States. The rule for "outside" is the database's own.
  // Unknown is a request with no country, or ZZ: the visitor could have been anywhere, India included. XK counts as
  // outside, although the database's list does not name it.
  const originFrom = (country, outsideByRule) => {
    const unknown = !country || country === 'ZZ';
    return { outside_us: !unknown && (outsideByRule === true || country === 'XK'), location_unknown: unknown, access_country: unknown ? null : country };
  };
  async function origin(executor, requestId) {
    const row = await first(executor,
      `SELECT NOT pos01_request_is_us($1) AS outside_us,
              (SELECT min(to_jsonb(i)->>'quote_country_code') FROM order_request_items i WHERE i.order_request_id = $1) AS country`, [requestId]);
    return originFrom(row.country, row.outside_us);
  }
  async function confirmedForUs(executor, requestId, input) {
    const from = await origin(executor, requestId);
    if (!from.outside_us && !from.location_unknown) return {};
    if (input.confirm_us_sale !== true) {
      refuse(409, 'US_SALE_NOT_CONFIRMED', `${from.location_unknown ? 'The location this request came from is not confirmed.' : 'This request came from a connection outside the United States.'} Record it only if the sale is being made in the United States, and confirm that first.`);
    }
    return { us_sale_confirmed_for_connection_in: from.access_country || 'unknown' };
  }

  async function found(executor, id, lock = '') {
    const request = await first(executor, `SELECT * FROM order_requests WHERE id = $1 ${lock}`, [id]);
    if (!request) refuse(404, 'REQUEST_NOT_FOUND', 'Website request not found.');
    return request;
  }

  // Confirmed requests: those waiting to be recorded, then those with a sale that is not finished yet.
  async function list() {
    const found_ = await rows(pool,
      `SELECT o.id, o.customer_name, o.created_at, to_jsonb(o)->>'quote_total' AS quote_total, to_jsonb(o)->>'quote_currency' AS quote_currency,
              NOT pos01_request_is_us(o.id) AS outside_us,
              (SELECT min(to_jsonb(i)->>'quote_country_code') FROM order_request_items i WHERE i.order_request_id = o.id) AS access_country,
              s.id AS sale_id, s.status AS sale_status, (s.status = 'COMPLETED') AS part_sold,
              (SELECT coalesce(sum(i.quantity), 0)::int FROM order_request_items i WHERE i.order_request_id = o.id) AS pieces,
              (SELECT string_agg(i.snapshot_title, ', ' ORDER BY i.id) FROM order_request_items i WHERE i.order_request_id = o.id) AS items
         FROM order_requests o
         LEFT JOIN LATERAL (SELECT id, status FROM sales WHERE order_request_id = o.id AND status <> 'CANCELLED'
                             ORDER BY (status IN ('DRAFT', 'OPEN')) DESC, id DESC LIMIT 1) s ON true
        WHERE o.status = 'CONFIRMED'
        ORDER BY (s.id IS NOT NULL), o.created_at, o.id LIMIT 200`);
    return found_.map((r) => ({ ...r, ...originFrom(r.access_country, r.outside_us) }));
  }

  // What the screen needs to turn one request into a sale: what was asked, what was quoted and what can be given.
  async function preview(id) {
    const request = await found(pool, id);
    const sale = await liveSale(pool, id);
    const all = await itemsOf(pool, id);
    // A completed sale that kept a piece: this is a follow-on, and only the kept pieces are offered.
    const earlier = sale || request.status !== 'CONFIRMED' ? null : await lastDoneSale(pool, id);
    const kept = earlier ? await keptItems(pool, id, all) : [];
    const followOn = !!earlier && kept.length > 0;
    const items = [];
    for (const item of followOn ? kept : all) {
      const artwork = item.artwork_id ? await db.getArtworkById(item.artwork_id) : null;
      const sizes = (artwork && artwork.sizes) || [];
      const sizeUnknown = sizes.length > 0 && !sizes.some((z) => z.id === item.artwork_size_id);
      const units = artwork && !sizeUnknown
        ? await rows(pool,
          `SELECT u.id FROM physical_inventory u
            WHERE u.artwork_id = $1 AND u.artwork_size_id IS NOT DISTINCT FROM $2 AND u.status = 'AVAILABLE'
              AND NOT EXISTS (SELECT 1 FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE l.physical_inventory_id = u.id AND l.active)
            ORDER BY u.id`, [artwork.id, item.artwork_size_id])
        : [];
      const reserved = item.physical_inventory_id
        ? await first(pool, 'SELECT id, status FROM physical_inventory WHERE id = $1', [item.physical_inventory_id]) : null;
      const quoted = usdQuote(item);
      const catalogueCents = artwork ? listCents(artwork, item.artwork_size_id) : null;
      items.push({
        item_id: item.id, title: item.snapshot_title, sku: item.snapshot_sku || null, size_label: item.snapshot_size_label || null,
        image: item.snapshot_image || null, quantity: item.quantity,
        not_in_stock_when_requested: item.inquiry_type === 'AVAILABILITY',
        quoted_price: quoted === null ? null : fromMinor(quoted),
        // Kept for the owner to read when a US dollar price has to be entered; never used as the price.
        other_quote: quoted === null ? quoteOf(item) : null,
        price_when_requested_usd: item.snapshot_price_usd === null || item.snapshot_price_usd === undefined ? null : item.snapshot_price_usd,
        catalogue_price: catalogueCents === null ? null : fromMinor(catalogueCents),
        reserved_unit: reserved ? { id: reserved.id, usable: reserved.status === 'RESERVED' } : null,
        available_units: units.map((u) => u.id),
        made_to_order_allowed: !!artwork && !sizeUnknown && (item.snapshot_availability === 'MADE_TO_ORDER' || artwork.status === 'MADE_TO_ORDER'),
        in_catalogue: !!artwork,
        size_unknown: sizeUnknown,
      });
    }
    return {
      request: {
        id: request.id, status: request.status, created_at: request.created_at, customer_name: request.customer_name,
        customer_email: request.customer_email, customer_phone: request.customer_phone, customer_message: request.customer_message,
        ...(await origin(pool, id)),
      },
      sale: sale ? { id: sale.id, status: sale.status } : (earlier && !followOn ? { id: earlier.id, status: earlier.status } : null),
      // The earlier sale a follow-on continues, and what it already dealt with (shown, not asked again).
      follow_on: followOn ? { sale_id: earlier.id, settled: all.filter((i) => !kept.some((k) => k.id === i.id)).map((i) => ({ item_id: i.id, title: i.snapshot_title, quantity: i.quantity })) } : null,
      items,
    };
  }

  // The lines of the sale, from the request as it is now (locked) and the choices made for each of its items.
  async function linesFrom(c, items, input, actor) {
    const exclusions = [];
    const decisions = [];
    const choices = new Map(input.items.map((x) => [x.item_id, x]));
    if (items.length !== choices.size || items.some((i) => !choices.has(i.id))) {
      refuse(409, 'REQUEST_CHANGED', 'The items of this request are not the ones on your screen. Reload it.');
    }
    const lines = [];
    for (const item of items) {
      const choice = choices.get(item.id);
      const name = `"${item.snapshot_title}"`;
      const sold = (choice.include_reserved ? 1 : 0) + choice.unit_ids.length + choice.made_to_order;
      if (sold + choice.not_sold !== item.quantity) {
        refuse(400, 'QUANTITY_MISMATCH', `${name}: the request is for ${item.quantity}, but ${sold + choice.not_sold} are accounted for.`, { item_id: item.id });
      }
      if (choice.include_reserved && !item.physical_inventory_id) refuse(409, 'REQUEST_CHANGED', `${name} has no reserved piece any more. Reload the request.`);
      // A reserved piece that is not on the sale is neither released nor forgotten by accident: someone decides, and it is written down.
      if (item.physical_inventory_id && !choice.include_reserved) {
        const held = await first(c, 'SELECT status FROM physical_inventory WHERE id = $1', [item.physical_inventory_id]);
        if (held && held.status === 'RESERVED') {
          if (!choice.reserved_decision) {
            refuse(400, 'RESERVED_DECISION_REQUIRED', `${name}: piece #${item.physical_inventory_id} is reserved for this request but is not on the sale. Say whether to release it or keep it reserved.`, { item_id: item.id });
          }
          decisions.push({ item_id: item.id, physical_inventory_id: item.physical_inventory_id, decision: choice.reserved_decision });
        }
      }
      if (choice.not_sold > 0) {
        exclusions.push({ item_id: item.id, title: item.snapshot_title, quantity: choice.not_sold, reason: choice.not_sold_reason, customer_agreed: true });
      }
      if (!sold) continue;

      const quoted = usdQuote(item);
      if (quoted !== null) {
        if (choice.priceMinor !== null && choice.priceMinor !== quoted) {
          refuse(400, 'QUOTED_PRICE_FIXED', `${name} was quoted at $${fromMinor(quoted)}. A quoted price is not changed; the owner can give a discount.`, { item_id: item.id });
        }
      } else {
        if (!isOwner(actor)) refuse(403, 'OWNER_PRICE_REQUIRED', `${name} has no quote in US dollars. Only the owner account can set its price, so the owner records this request.`);
        if (choice.priceMinor === null || choice.priceMinor <= 0) refuse(400, 'PRICE_REQUIRED', `Enter the US dollar price for ${name}.`, { item_id: item.id });
      }
      const artwork = item.artwork_id ? await db.getArtworkById(item.artwork_id) : null;
      const base = {
        physical_inventory_id: null, artwork_id: null, artwork_size_id: null, title: item.snapshot_title, quantity: 1,
        unitMinor: quoted === null ? choice.priceMinor : quoted, discountMinor: 0, discountReason: null,
        order_request_item_id: item.id, quoted: true,
      };
      const made = [];
      if (choice.include_reserved) {
        made.push({ ...base, line_type: 'UNIT', physical_inventory_id: item.physical_inventory_id, reserved_for_request: true });
      }
      if (choice.unit_ids.length) {
        const units = await rows(c, 'SELECT id, artwork_id, artwork_size_id FROM physical_inventory WHERE id = ANY($1)', [choice.unit_ids]);
        for (const id of choice.unit_ids) {
          const unit = units.find((u) => u.id === id);
          if (!unit || unit.artwork_id !== item.artwork_id || unit.artwork_size_id !== item.artwork_size_id) {
            refuse(409, 'UNIT_MISMATCH', `Piece #${id} is not ${name} in the size that was requested.`, { physical_inventory_id: id });
          }
          made.push({ ...base, line_type: 'UNIT', physical_inventory_id: id });
        }
      }
      if (choice.made_to_order) {
        if (artwork) {
          if (item.snapshot_availability !== 'MADE_TO_ORDER' && artwork.status !== 'MADE_TO_ORDER') {
            refuse(409, 'NOT_MADE_TO_ORDER', `${name} is not made to order. Choose pieces in stock.`, { item_id: item.id });
          }
          made.push({ ...base, line_type: 'MADE_TO_ORDER', artwork_id: artwork.id, artwork_size_id: item.artwork_size_id, quantity: choice.made_to_order });
        } else {
          // No longer in the catalogue: it can only be sold as wording and a price, which is the owner's to decide.
          made.push({ ...base, line_type: 'CUSTOM', title: [item.snapshot_title, item.snapshot_size_label].filter(Boolean).join(' · '), quantity: choice.made_to_order });
        }
      }
      // The discount is for the item as a whole. It is shared over the item's lines in proportion to what each costs, so
      // the shares add up to the discount exactly and no line is discounted by more than it costs.
      if (choice.discountMinor > 0) {
        const gross = made.map((l) => l.quantity * l.unitMinor);
        if (choice.discountMinor > gross.reduce((a, b) => a + b, 0)) {
          refuse(400, 'DISCOUNT_TOO_LARGE', `The discount on ${name} is more than the price of the pieces sold.`, { item_id: item.id });
        }
        const shares = distribute(choice.discountMinor, gross.map((g) => BigInt(g)));
        made.forEach((l, i) => { l.discountMinor = shares[i]; l.discountReason = choice.discountReason; });
      }
      lines.push(...made);
    }
    if (!lines.length) refuse(400, 'NOTHING_TO_SELL', 'Choose at least one piece to sell. If the customer is buying nothing, cancel the request instead.');
    if (input.deliveryMinor !== null) {
      lines.push({ line_type: 'DELIVERY', physical_inventory_id: null, artwork_id: null, artwork_size_id: null, title: 'Delivery', quantity: 1,
        unitMinor: input.deliveryMinor, discountMinor: 0, discountReason: null });
    }
    if (lines.length > MAX_SALE_LINES) refuse(400, 'INVALID_INPUT', `A sale can have at most ${MAX_SALE_LINES} lines.`);
    return { lines, exclusions, decisions };
  }

  // What the audit remembers about the conversion.
  const converted = (made, lines) => ({
    transferred: lines.filter((l) => l.reserved_for_request).map((l) => l.physical_inventory_id),
    reserved: lines.filter((l) => l.line_type === 'UNIT' && !l.reserved_for_request).map((l) => l.physical_inventory_id),
    exclusions: made.exclusions,
    reserved_decisions: made.decisions,
    not_sold: made.exclusions.map((x) => ({ item_id: x.item_id, quantity: x.quantity })),
  });

  async function convert(requestId, input, actor) {
    const wanted = await itemsOf(pool, requestId);
    const prices = await catalogue(wanted.map((i) => ({ artwork_id: i.artwork_id })));
    const asked = { ...input, order_request_id: requestId };
    try {
      return await once(asked, (hash) => transaction(async (c) => {
        const request = await found(c, requestId, 'FOR UPDATE');
        const existing = await liveSale(c, requestId);
        if (existing) refuse(409, 'ALREADY_CONVERTED', `This request is already on sale #${existing.id}.`, { sale_id: existing.id });
        if (request.status !== 'CONFIRMED') {
          const done = await lastDoneSale(c, requestId);
          if (done) refuse(409, 'ALREADY_CONVERTED', `This request is already on sale #${done.id}.`, { sale_id: done.id });
          refuse(409, 'REQUEST_NOT_CONFIRMED', `Only a confirmed request can be sold. This one is ${request.status.toLowerCase().replace('_', ' ')}.`);
        }
        const everything = await itemsOf(c, requestId, 'FOR UPDATE');
        // Already sold: only a piece the earlier sale kept for the customer can be sold again, on a sale of its own.
        const earlier = await lastDoneSale(c, requestId);
        const kept = earlier ? await keptItems(c, requestId, everything) : [];
        if (earlier && !kept.length) refuse(409, 'ALREADY_CONVERTED', `This request is already on sale #${earlier.id}.`, { sale_id: earlier.id });
        const items = earlier ? kept : everything;
        // A follow-on sells only the pieces kept for this customer: no other stock, no made-to-order work.
        const sameItems = items.length === input.items.length && items.every((i) => input.items.some((x) => x.item_id === i.id));
        if (earlier && sameItems && input.items.some((x) => (x.unit_ids && x.unit_ids.length) || x.made_to_order > 0)) {
          refuse(400, 'KEPT_PIECES_ONLY', 'This sale can sell only the pieces kept reserved for the customer.');
        }
        const usConfirmation = await confirmedForUs(c, requestId, input);
        const chosen = await linesFrom(c, items, input, actor);
        const { lines } = chosen;
        const { id } = await first(c, "INSERT INTO sales (client_request_id, channel, order_request_id, created_by) VALUES ($1, 'WEBSITE', $2, $3) RETURNING id",
          [input.client_request_id, requestId, actor.username]);
        const made = await writeCart(c, id, {
          tax_location_id: input.tax_location_id, lines, ship_to: input.ship_to, exemption: input.exemption,
          customer: { name: request.customer_name, email: request.customer_email, phone: request.customer_phone },
        }, prices, 1, actor);
        await audit(c, 'SALE_CREATED', id, actor, { request_hash: hash, order_request_id: requestId, ...usConfirmation, ...made });
        await holdIn(c, await first(c, 'SELECT * FROM sales WHERE id = $1 FOR UPDATE', [id]), null, actor);
        await audit(c, 'REQUEST_CONVERTED', id, actor, { order_request_id: requestId, ...(earlier ? { follow_on_of: earlier.id } : {}), ...converted(chosen, lines) });
        return view(c, id);
      }));
    } catch (error) {
      // The same submission arriving twice at the same moment: the second waits for the request, then finds the sale the
      // first one made. That is its own answer, not a refusal.
      if (error instanceof InvError && error.code === 'ALREADY_CONVERTED') {
        const mine = await first(pool, 'SELECT client_request_id FROM sales WHERE id = $1', [error.extra.sale_id]);
        if (mine && mine.client_request_id === input.client_request_id) return once(asked, async () => { throw error; });
      }
      throw error;
    }
  }

  // Owner only. A request already paid and delivered before this system recorded sales: it becomes a past sale with its
  // real date, its real payments (each with its own date) and the tax actually collected, through the same past-sale code
  // the owner's other past sales use. Its reserved pieces are sold from RESERVED once; nothing is reserved or moved twice.
  async function convertPast(requestId, input, actor) {
    if (!isOwner(actor)) refuse(403, 'OWNER_ONLY', 'Only the owner account can record a sale that already happened.');
    const past = input.historical;
    if (!past) refuse(400, 'INVALID_INPUT', 'historical is required.');
    const wanted = await itemsOf(pool, requestId);
    const prices = await catalogue(wanted.map((i) => ({ artwork_id: i.artwork_id })));
    const asked = { ...input, order_request_id: requestId };
    return once(asked, (hash) => transaction(async (c) => {
      const request = await found(c, requestId, 'FOR UPDATE');
      const existing = (await liveSale(c, requestId)) || (await lastDoneSale(c, requestId));
      if (existing) refuse(409, 'ALREADY_CONVERTED', `This request is already on sale #${existing.id}.`, { sale_id: existing.id });
      if (request.status !== 'CONFIRMED') {
        refuse(409, 'REQUEST_NOT_CONFIRMED', `Only a confirmed request can be recorded. This one is ${request.status.toLowerCase().replace('_', ' ')}.`);
      }
      const items = await itemsOf(c, requestId, 'FOR UPDATE');
      const usConfirmation = await confirmedForUs(c, requestId, input);
      const made = await linesFrom(c, items, input, actor);
      // Past made-to-order or delivered work is only recorded once the owner says the customer has it.
      const handedOver = made.lines.some((l) => l.line_type === 'MADE_TO_ORDER') || made.lines.some((l) => l.line_type === 'DELIVERY') || !!input.ship_to.state;
      if (handedOver && !past.fulfilmentConfirmed) {
        refuse(409, 'FULFILMENT_NOT_CONFIRMED', 'Confirm that the customer already has the order: the made-to-order artwork finished and the delivery made.');
      }
      const lines = [...made.lines];
      return historicalIn(c, {
        client_request_id: input.client_request_id, sale_date: past.sale_date, already_reported: past.already_reported,
        tax_location_id: input.tax_location_id, stateTaxMinor: past.stateTaxMinor, localTaxMinor: past.localTaxMinor,
        customer: { name: request.customer_name, email: request.customer_email, phone: request.customer_phone },
        ship_to: input.ship_to, exemption: input.exemption, lines, payments: past.payments,
      }, actor, hash, prices, { requestId, converted: { ...converted(made, lines), ...usConfirmation, ...(handedOver ? { fulfilment_confirmed: true } : {}) } });
    }));
  }

  // Owner only. A part-sold request whose kept piece is let go: the piece goes back on sale and the request is closed. Both are written down.
  async function closeRemainder(requestId, { note }, actor) {
    if (!isOwner(actor)) refuse(403, 'OWNER_ONLY', 'Only the owner account can close what is left of a request.');
    return transaction(async (c) => {
      const request = await found(c, requestId, 'FOR UPDATE');
      const open = await liveSale(c, requestId);
      if (open) refuse(409, 'FOLLOW_ON_OPEN', `Sale #${open.id} is open for this request. Complete or cancel it first.`, { sale_id: open.id });
      const sale = await lastDoneSale(c, requestId);
      if (!sale || sale.status !== 'COMPLETED') refuse(409, 'NOT_PART_SOLD', 'Only a request whose sale is completed can be closed this way.');
      if (request.status === 'FULFILLED') return view(c, sale.id);
      const items = await itemsOf(c, requestId, 'FOR UPDATE');
      const held = items.filter((i) => i.physical_inventory_id);
      const units = held.length
        ? await rows(c, "SELECT id, artwork_id, status FROM physical_inventory WHERE id = ANY($1) AND status = 'RESERVED' ORDER BY id FOR UPDATE", [held.map((i) => i.physical_inventory_id)])
        : [];
      await moveUnits(c, units, 'AVAILABLE', 'RESERVATION_RELEASED', sale.id, `Kept piece let go when request #${requestId} was closed`, actor);
      // Only the pieces let go are unlinked; one an earlier sale sold stays with its item.
      const letGo = new Set(units.map((u) => u.id));
      const unlink = held.filter((i) => letGo.has(i.physical_inventory_id));
      if (unlink.length) await c.query('UPDATE order_request_items SET physical_inventory_id = NULL WHERE id = ANY($1)', [unlink.map((i) => i.id)]);
      await c.query("UPDATE order_requests SET status = 'FULFILLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [requestId]);
      await audit(c, 'REQUEST_REMAINDER_CLOSED', sale.id, actor, { order_request_id: requestId, released: units.map((u) => u.id), note });
      return view(c, sale.id);
    });
  }

  return { list, preview, convert, convertPast, closeRemainder };
}

module.exports = { createRequestRepository };
