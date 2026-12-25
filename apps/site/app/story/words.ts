import { ORDER, TESTS } from "./session.ts";

/* Every sentence of the story, once. The still pictures and the moving stage say the same. */

export const SENTENCES = ["See what changed.", "See why it changed.", "Check what the agent said."] as const;

/** What each part shows, for a reader who does not see it. */
export const TOLD = [
  "Source code scrolls past, too fast to read. Then the four changed files open. RetryWorker.ts no longer calls Stripe itself, and ChargeService.ts now sends an idempotency key with every charge.",
  `Checkout and the retry worker both send order ${ORDER} to Stripe. Without the idempotency key, the customer is charged twice. With it, the customer is charged once.`,
  `The agent reported that all tests pass. ${TESTS} tests passed after the first two files were changed. Then payments.md and stripe.ts changed, and the tests did not run again.`,
] as const;

export const SENDERS = ["from checkout", "from the retry worker"] as const;
export const SWITCH = "Send the idempotency key";
