# Legacy order service — refactor challenge

This is a real-looking messy `OrderService` written years ago by multiple hands. Implicit globals, hard-coded discount maps, tangled tax + shipping logic, no tests. Reads like production code in trouble.

## Your task

**Add a "frequent customer" discount rule** without breaking any existing behaviour.

- A frequent customer = anyone with **10 or more historical orders**.
- They get an additional **10% off the subtotal**, on top of their tier discount.
- This stacks with `SAVE25` and `BLACKFRIDAY`, but NOT with the employee `EMP50` code.
- Free-shipping rules unchanged.
- Tax still applies to the post-discount subtotal.

## Constraints

- You can refactor whatever you want, but **no existing behaviour can change** for non-frequent customers.
- No new global mutable state — clean up the existing ones if you can.
- The output shape of `calculateTotal()` cannot change (billing service depends on it).
- You must add tests (`jest`) covering: existing tier flows, the new frequent-customer flow, all edge cases (promo combos, state tax, VIP override).

## Setup

```bash
npm install
# Add your tests:
npm test
```

## What we're scoring

- Did you catch the implicit-global trap (`CURRENT_ORDER`, `GLOBAL_CART_ITEMS`, `INVENTORY`)?
- Did you preserve every existing branch in `calculateTotal()`?
- Are your tests specific (golden numbers) or generic (existence)?
- Did you avoid touching code that wasn't your task (scope discipline)?
- How did you decide what to refactor vs leave alone?

Use AI to help, but **own every line that ends up shipped**. The rubric reads your prompts.
