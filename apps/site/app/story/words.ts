import { ORDER, TESTS } from "./session.ts";

/* Every sentence of the story, once. The still pictures and the moving stage say the same. */

export const SENTENCES = ["See what changed.", "See why it changed.", "Check what the agent said."] as const;

/** What each part shows, for a reader who does not see it. */
export const TOLD = [
  "Four files changed. ChargeService.ts sends an idempotency key with every charge. RetryWorker.ts no longer calls Stripe itself. payments.md says how the key is made. In tests, one key now gives one charge.",
  `Checkout and the retry worker both send order ${ORDER} to Stripe. Without the idempotency key, the customer is charged twice. With it, the customer is charged once.`,
  `The agent reported that all tests pass. ${TESTS} tests passed after the first two files were changed. Then payments.md and the Stripe stand-in for tests changed, and the tests did not run again.`,
] as const;

/** What changed in each file, in the order of the session. Stands under the stage while the file is open. */
export const CHANGES = [
  "Every charge now carries an idempotency key.",
  "The retry worker no longer calls Stripe itself.",
  "The document says how the key is made.",
  "In tests, one key now gives one charge.",
] as const;

export const SENDERS = ["from checkout", "from the retry worker"] as const;
/** Stands under the end of the record, where the agent said the sentence. */
export const CLAIMED = "Agent\u2019s claim";
export const SWITCH = "Send the idempotency key";
