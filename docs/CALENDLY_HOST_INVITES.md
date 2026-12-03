# Trevon's individual Calendly invitations

The authenticated POST /api/ufyt/calendly-host-invite endpoint sends a separate private
calendar request/cancellation only to trevon@apextaxteam.com. Recipient, sender and
organizer are fixed in ufyt-calendly-host-invites.js; callers cannot supply recipients,
HTML or arbitrary ICS. Existing UFYT_INTEGRATION_SECRET and UFYT_RESEND_API_KEY are
reused. Request bodies are bounded/validated; errors are generic. Native client
confirmations, lead/CRM state, reminders and all existing routes stay on their existing
handlers. No DB change is needed in the lead Worker.

The caller is the existing ufyt-booking Worker. It discovers Calendly changes in the
shared Google calendar on the one-minute retry tick and retains D1 revisions, leases,
provider receipts and bounded idempotent retries. It does not use /api/ufyt/booked.
See docs/CALENDAR_SYNC.md on the ufyt-calendar-sync-20261202 booking branch.

Production version: e40fd50d-4854-4eb5-9865-59b0990d1832. Previous version:
1cd9c6c8-3c47-430b-b75e-bede20c0ef43. All existing bindings, compatibility date/flags,
routes and cron were preserved; downloaded code matches the tested build.

This source branch deliberately captures the existing live deployment before adding
four routing/import lines and the independent mailer module. The source was recovered
from /Users/beef/conductor/workspaces/unfuck/damascus-v1/integrations/lead-intake and
its build matched the downloaded live module exactly after stripping bundle comments.
The repository main's later Twilio call/SMS implementation is not live, so its calls/SMS
tests target undeployed exports and cannot run against this production baseline.
They remain preserved. Do not deploy/rebase this branch over newer Twilio work without
reconciling that source; do not claim the full repository npm test suite passes here.

Run npm run test:production for the 53 tests applicable to the current live stack,
including the new authenticated endpoint, sole recipient, ICS escaping/UID/sequence,
update/cancel, no CRM access, bounded body and provider error checks. The existing
quick-launch browser test now has a self-contained copy of its exact production asset
under test/fixtures (from damascus-v1/integrations/marketing).

A synthetic guest-free internal Google event generated a live provider-accepted request
to Trevon; deletion generated the matching cancellation. No real Calendly booking or
customer message was created. Inbox/calendar receipt/acceptance by Trevon was not inspected.
Local evidence: lilongwe/.context/trevon-invite-live-receipts.json and
trevon-live-test-state.json. Rollback must also disable CALENDLY_TREVON_INVITES_ENABLED
in booking, or queued internal invitations will keep retrying an absent receiver.


## December 3 shared CRM integration

A separate /api/ufyt/calendly-booking route now imports appointment facts, updates the
canonical booked lead/CRM meeting, stops acquisition follow-ups and queues the usual
reminders/outcome jobs. It never calls the ordinary booking confirmation/alert senders.
The host-invite route remains independent, so Alonzo's already-sent calendar invitation
was not resent. Both routes reuse a bounded common integration-auth reader.

Current production lead version bfededbc-adf4-4a70-b72a-dbe6cb99c906; booking version
ba877b08-54bc-4cd2-a8a4-f77d27d589dc. Migration 0010 adds only the import ledger; source
booking migration 0004 adds a separate CRM outbox/review table. Existing bindings were
preserved, with only the documented notification-policy and CRM feature flags added.

Calendly event UI verified no automations, email/text reminders or follow-up on December 3.
UFYT_CALENDLY_CLIENT_REMINDERS_ENABLED=true therefore queues the existing 24h/1h client
reminders exactly once. Calendly owns initial confirmations. An import has no immediate
mail call; only staff/outcome and reviewed reminder jobs are queued. The sender also
checks reminder ownership at send time. Native changes/cancellations reconcile on the
minute tick, keep sent jobs immutable and preserve unrelated meetings.

44 booking tests and 66 production-supported lead tests pass, including exact-email and
canonical duplicate identity, no-email replay, lease/revision ordering, cancellation,
reschedule, sent-reminder preservation, sender policy and unchanged 9:30 fixtures. The
new source import is hands-on verified with Alonzo's real booking: visible in CRM, one
appointment, one activity, five jobs, no confirmation or host-invite resend. See booking
docs/CALENDAR_SYNC.md for operation, policy ownership, ambiguity handling and recovery.
