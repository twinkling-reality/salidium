import { ORDER, TESTS } from "./session.ts";

/* Every sentence of the story, once. The still pictures and the moving stage say the same. */

export const SENTENCES = ["See what changed.", "See why it changed.", "Check what the agent said."] as const;

/** What each part shows, for a reader who does not see it. */
export const TOLD = [
  "Source code goes past too fast to read. Four files have changed. RetryWorker.ts loses its own charge, and ChargeService.ts now sends a key with every charge.",
  `Checkout and the retry worker both send order ${ORDER} to Stripe. Without the key the customer is charged twice. With the same key for the same order, once.`,
  `The agent said: All tests pass. ${TESTS} tests passed after the first two files. Then payments.md and stripe.ts changed, and no test has run since.`,
] as const;

export const SENDERS = ["from checkout", "from the retry worker"] as const;
export const SWITCH = "Send the same key for the same order";
