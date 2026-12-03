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
