/**
 * The version of the redaction rules, over which stored history is cleaned once. Raise it with every
 * change that makes `redactEvent` or the redactor hide more, so what older rules let through is
 * removed from what is already stored.
 */
export const REDACTION_VERSION = '2026-12-23.1';
