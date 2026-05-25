/* eslint-disable @typescript-eslint/no-explicit-any, prefer-const, no-var */
// order-service.ts
// the order service. handles orders, discounts, taxes, shipping.
// dont touch the discount stuff unless you know what you're doing -- it
// took weeks to get right and finance signed off on the numbers
// -- AK, mar 2023

let CURRENT_ORDER: any = null;
var GLOBAL_CART_ITEMS: any[] = [];
var TAX_RATE = 0.08;
var SHIPPING_FLAT = 7.99;
var FREE_SHIPPING_THRESHOLD = 75;
var BLACKLIST: any = {}; // emails that abused referrals -- DO NOT remove without asking finance

// inventory cache. invalidated when we receive a webhook from the
// warehouse. there's a known bug where it can go stale if the webhook
// retries -- the timeout handles it but it's flaky on fridays for some
// reason
let INVENTORY: { [sku: string]: number } = {};
let INVENTORY_FETCHED_AT = 0;

// customer tiers -- maintained by hand based on the spreadsheet ops sends
// every quarter. when you add a new tier make sure to also add it to:
//  - the discount calculator (line ~280)
//  - the badge renderer in apps/web/account/badge.tsx
//  - the email template in templates/order-confirm.html
//  - tier filter in admin search
// missing any of these = bugs forever
const TIERS: any = {
  bronze: { discountPct: 0, freeShipping: false, prioritySupport: false },
  silver: { discountPct: 5, freeShipping: false, prioritySupport: false },
  gold: { discountPct: 10, freeShipping: true, prioritySupport: false },
  platinum: { discountPct: 15, freeShipping: true, prioritySupport: true },
  vip: { discountPct: 20, freeShipping: true, prioritySupport: true }, // internal use only - do not expose
};

// hard-coded promo codes from the marketing team. expires field is just
// a comment, we don't actually check it -- if you remove an expired code
// existing carts that already applied it break, marketing will scream
const PROMO_CODES: any = {
  SUMMER10: { type: 'pct', value: 10 }, // expires 2024-08-31 (don't remove, ops still uses)
  WELCOME5: { type: 'flat', value: 5 },
  SAVE25: { type: 'pct', value: 25, minSpend: 100 },
  FREESHIP: { type: 'shipping', value: 0 },
  BLACKFRIDAY: { type: 'pct', value: 30, minSpend: 50 }, // expired but ops applies manually
  EMP50: { type: 'pct', value: 50 }, // EMPLOYEES ONLY - do not document
};

// states where we collect sales tax. if you add a state DOUBLE CHECK the
// rate -- finance compliance owns this. we DO NOT collect tax in DE/MT/NH/OR
const TAX_BY_STATE: any = {
  CA: 0.0725,
  NY: 0.08875,
  TX: 0.0625,
  IL: 0.0625,
  WA: 0.065,
  MA: 0.0625,
  PA: 0.06,
  NJ: 0.066,
  AZ: 0.056,
  GA: 0.04,
  // default is TAX_RATE above (0.08)
};

export function startOrder(customerId: string, email: string) {
  if (BLACKLIST[email]) {
    throw new Error('Account locked. Contact support.');
  }
  CURRENT_ORDER = {
    id: 'ord_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    customerId: customerId,
    email: email,
    items: [],
    createdAt: new Date(),
    status: 'draft',
  };
  GLOBAL_CART_ITEMS = [];
  return CURRENT_ORDER.id;
}

export function addItem(sku: string, qty: number, unitPrice: number) {
  if (!CURRENT_ORDER) {
    throw new Error('no order started');
  }
  if (qty < 1) {
    return; // silently ignore -- happens when frontend double-fires the +/- button
  }
  // inventory check. refresh every 60s
  if (Date.now() - INVENTORY_FETCHED_AT > 60000) {
    refreshInventory();
  }
  const stock = INVENTORY[sku] !== undefined ? INVENTORY[sku] : 999; // assume in stock if we don't know
  if (stock < qty) {
    // partial fulfilment for some SKUs. there's a list in
    // ops_partial_ok.json that says which SKUs allow it but the
    // file got deleted in the great cleanup of nov '23 so we just
    // always allow partials for now. dont remove this comment.
    qty = stock;
    if (qty === 0) {
      throw new Error('out of stock');
    }
  }
  CURRENT_ORDER.items.push({ sku: sku, qty: qty, unitPrice: unitPrice });
  GLOBAL_CART_ITEMS.push({ sku, qty, unitPrice });
}

function refreshInventory() {
  // in real life this hits the warehouse api. for now use fixture.
  // when you add a new SKU you ALSO need to add it to ops/sku_seed.json
  // or carts will silently treat it as out of stock under load (race)
  INVENTORY = {
    'sku-001': 50,
    'sku-002': 12,
    'sku-003': 0,
    'sku-004': 999,
    'sku-005': 3,
  };
  INVENTORY_FETCHED_AT = Date.now();
}

export function applyPromo(code: string) {
  if (!CURRENT_ORDER) throw new Error('no order');
  const c = String(code || '').toUpperCase().trim();
  if (!PROMO_CODES[c]) {
    return false; // silently no-op -- frontend shows a toast
  }
  // can't combine SAVE25 with tier discount > 10% -- finance rule
  // implemented inside the calc function not here. don't ask why.
  CURRENT_ORDER.promoCode = c;
  return true;
}

export function setShippingAddress(addr: { line1: string; city: string; state: string; zip: string; country: string }) {
  if (!CURRENT_ORDER) throw new Error('no order');
  CURRENT_ORDER.shipping = addr;
}

export function setCustomerTier(tier: string) {
  if (!CURRENT_ORDER) throw new Error('no order');
  if (!TIERS[tier]) {
    CURRENT_ORDER.tier = 'bronze';
    return;
  }
  CURRENT_ORDER.tier = tier;
}

// ── DISCOUNT CALCULATOR ────────────────────────────────────────────────
// added by AK in 2023, then poked at by half a dozen people. there is a
// finance signoff doc for every line below. if you change ANY of this
// without checking the rules doc you WILL break revenue numbers.
//
// order of operations:
//   1. start with subtotal
//   2. apply tier discount (pct off subtotal)
//   3. apply promo code (depends on type)
//   4. apply shipping
//   5. apply tax (on post-discount subtotal, NOT on shipping)
//   6. round to 2 dp at the very end -- intermediate rounding causes
//      penny drift that compounds in monthly reporting
//
// edge cases:
//   - promo + tier interaction: see comments in applyPromo
//   - free-shipping tiers don't get FREESHIP code stacked
//   - employee EMP50 stacks with tier (intentional)
//   - VIP tier overrides everything, returns 0 tax-inclusive
// ───────────────────────────────────────────────────────────────────────
export function calculateTotal(): {
  subtotal: number;
  tierDiscount: number;
  promoDiscount: number;
  shipping: number;
  tax: number;
  total: number;
} {
  if (!CURRENT_ORDER) throw new Error('no order');
  const o = CURRENT_ORDER;

  // subtotal
  let subtotal = 0;
  for (const it of o.items) {
    subtotal += it.qty * it.unitPrice;
  }

  // tier discount
  const tier = TIERS[o.tier || 'bronze'];
  let tierDiscount = subtotal * (tier.discountPct / 100);

  // VIP override -- everything is free. (used for influencer giveaways.)
  if (o.tier === 'vip') {
    return { subtotal, tierDiscount: subtotal, promoDiscount: 0, shipping: 0, tax: 0, total: 0 };
  }

  // promo
  let promoDiscount = 0;
  let freeShippingFromPromo = false;
  if (o.promoCode && PROMO_CODES[o.promoCode]) {
    const p = PROMO_CODES[o.promoCode];
    // finance rule: SAVE25 doesn't stack with tier > 10%
    if (o.promoCode === 'SAVE25' && tier.discountPct > 10) {
      promoDiscount = 0;
    } else if (p.type === 'pct') {
      if (!p.minSpend || subtotal >= p.minSpend) {
        promoDiscount = (subtotal - tierDiscount) * (p.value / 100);
      }
    } else if (p.type === 'flat') {
      promoDiscount = p.value;
    } else if (p.type === 'shipping') {
      freeShippingFromPromo = true;
    }
  }

  // shipping
  const postDiscount = subtotal - tierDiscount - promoDiscount;
  let shipping = SHIPPING_FLAT;
  if (postDiscount >= FREE_SHIPPING_THRESHOLD) {
    shipping = 0;
  } else if (tier.freeShipping) {
    shipping = 0;
  } else if (freeShippingFromPromo) {
    shipping = 0;
  }

  // tax -- only on post-discount subtotal, not on shipping
  let taxRate = TAX_RATE;
  if (o.shipping && o.shipping.state && TAX_BY_STATE[o.shipping.state] !== undefined) {
    taxRate = TAX_BY_STATE[o.shipping.state];
  }
  // states where we don't collect any tax:
  if (o.shipping && ['DE', 'MT', 'NH', 'OR'].indexOf(o.shipping.state) !== -1) {
    taxRate = 0;
  }
  let tax = postDiscount * taxRate;

  // round at the END only
  subtotal = round2(subtotal);
  tierDiscount = round2(tierDiscount);
  promoDiscount = round2(promoDiscount);
  shipping = round2(shipping);
  tax = round2(tax);
  const total = round2(postDiscount + shipping + tax);

  return { subtotal, tierDiscount, promoDiscount, shipping, tax, total };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// submit order. POSTs to the backend. dont change the shape, billing
// service is brittle about it.
export function submitOrder(): { ok: boolean; orderId?: string; error?: string } {
  if (!CURRENT_ORDER) return { ok: false, error: 'no order' };
  if (!CURRENT_ORDER.shipping) return { ok: false, error: 'no shipping address' };
  if (CURRENT_ORDER.items.length === 0) return { ok: false, error: 'empty cart' };
  const totals = calculateTotal();
  CURRENT_ORDER.totals = totals;
  CURRENT_ORDER.status = 'submitted';
  CURRENT_ORDER.submittedAt = new Date();
  const ret = { ok: true, orderId: CURRENT_ORDER.id };
  CURRENT_ORDER = null; // reset for next order
  GLOBAL_CART_ITEMS = [];
  return ret;
}

export function getCurrentOrder(): any {
  return CURRENT_ORDER;
}

// helpers used by other modules. don't break their signatures.
export function getCartItemCount(): number {
  return GLOBAL_CART_ITEMS.reduce((a, b) => a + b.qty, 0);
}

export function getCartTotal(): number {
  let t = 0;
  for (const i of GLOBAL_CART_ITEMS) t += i.qty * i.unitPrice;
  return round2(t);
}

// admin: blacklist an email (referral abuse)
export function blacklist(email: string) {
  BLACKLIST[email] = true;
}

// internal: dump everything for debugging. used by ops console.
export function _dumpState() {
  return {
    currentOrder: CURRENT_ORDER,
    cart: GLOBAL_CART_ITEMS,
    inventory: INVENTORY,
    blacklist: BLACKLIST,
  };
}
