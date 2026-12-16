# Risk triage cheatsheet

| Area | Questions to ask |
|---|---|
| Database migration | Backward compatible with the currently deployed code? Locks a big table? Default values for existing rows? Reversible? |
| Auth / permissions | Is every new endpoint protected? Is the check on the server, not just the UI? Can user A reach user B's data by changing an id? |
| Money / billing | Rounding and currency? Idempotent if retried? What if the payment provider call times out after charging? |
| Background jobs | Safe to run twice? Safe to run concurrently? What if it crashes halfway? |
| Deletes | Soft or hard? Cascades? Is there a backup or undo? |
| Caching | When is it invalidated? Can a user see someone else's cached data? |
| Public API | Breaking change for existing clients? Versioned? |
| User data | Logged anywhere it shouldn't be? Retention? |
| Config / flags | Default value safe if the flag is missing? Rolled out gradually? |

## Example of a good blocking comment

> `orders/migrate_0042.sql:3` Adding `NOT NULL` without a default will fail on the ~2M existing rows, and the
> currently deployed code doesn't write this column yet. Split it: (1) add the column nullable with a
> default, deploy the code that writes it, backfill, then (2) add `NOT NULL` in a later migration.

## Example of a question instead of an accusation

> `jobs/send_invoice.py:58` If this job is retried after the email is sent but before `sent_at` is saved,
> does the customer get two invoices? An idempotency key on the send would rule it out.
