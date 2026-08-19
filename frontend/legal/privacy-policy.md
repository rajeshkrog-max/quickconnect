# Privacy policy

**Last updated: [DATE] · Effective from launch**

> ⚠️ PLACEHOLDER NOTICE: This document is a technically-accurate starting
> point aligned to the Digital Personal Data Protection Act, 2023 (DPDP)
> and IT Rules 2021. It is NOT a substitute for review by a qualified
> lawyer before real users sign up, and especially before phone-based
> verification goes live. Replace every [BRACKETED] field once your
> entity is incorporated and your OTP provider is finalised.

## Who we are

QuickConnect is operated by **[COMPANY NAME — TO BE UPDATED ON INCORPORATION]**
("we", "us", "the Company"). Until incorporation is complete, QuickConnect
is operated by its founder in an individual capacity, who acts as Data
Fiduciary under the DPDP Act for the purposes of this policy.

**Grievance Officer:** [YOUR NAME]
**Contact:** [YOUR EMAIL] · [YOUR PHONE]
**Response time:** we acknowledge grievances within 24 hours and resolve
or update you within 15 days, per IT Rules 2021 requirements.

## What we collect, and why

| Data | Why we collect it | How long we keep it |
|---|---|---|
| Phone number | To verify you're a real, unique person and prevent banned users from re-registering | For the life of your account. If your account is deleted voluntarily, your number is deleted with it. If your account is **suspended for a policy violation**, a one-way cryptographic hash (not the raw number) is retained for **[90] days** solely to block re-registration with the same number, then permanently deleted. |
| One-time verification code (OTP) | To confirm you control the phone number entered | Never stored by us — verification is handled by our SMS provider (see "Third parties who process data on our behalf" below) and only a pass/fail result is returned to us |
| College name (from ID verification, if applicable) | To confirm you're a real student, for campus-gated access | Until account deletion |
| Username | Shown to matched users instead of your real identity | Until account deletion |
| Device ID | To prevent abuse and rate-limit signups, stored in your browser's local storage | Until you clear it or delete your account |
| Chat message content | Delivered live between matched users only | **Not stored in plain text.** Only a one-way hash is kept, for 72 hours, to support abuse investigations — then permanently deleted unless a report is filed on that session, in which case it is retained until the report is resolved |
| Session metadata (match time, duration, topic keywords used to match) | To operate the matching engine and measure product health | 12 months, then anonymised (unlinked from your account) |
| ID/selfie image used for verification (if applicable) | To confirm you're a real, currently-enrolled student | **Deleted immediately after verification succeeds or fails.** We do not retain your raw ID document or selfie. |

We do not collect precise location, contacts, or anything from your device
beyond what's listed above.

## Why the matching is automated (and what that means for you)

QuickConnect's core function — pairing you with another user — is an
**automated decision**, made by a matching algorithm rather than a human,
based on: keyword/topic overlap between your submitted thought and other
waiting users', a declared or inferred emotion category, and intent type.
No human reviews or approves individual matches before they happen. This
automation exists to make matching fast enough to be useful (seconds, not
hours) and does not use any data beyond what's in the table above — no
inferred demographic, behavioural, or sensitive-category profiling is used
to decide who you're matched with.

## Third parties who process data on our behalf

We use the following processors, each bound to only use your data for the
purpose we specify, not their own purposes:

| Processor | What they process | Where |
|---|---|---|
| Supabase (database hosting) | All account and session data listed above | Mumbai, India (ap-south-1) |
| Railway (application hosting) | Live chat routing, matching logic | [CONFIRM REGION] |
| [SMS/OTP PROVIDER — e.g. MSG91] | Your phone number, for the sole purpose of sending and verifying a one-time code | [CONFIRM — India-based providers preferred] |
| Groq (AI inference) | The text of your submitted thought, to generate a conversation icebreaker | **Outside India — confirm region.** No chat message content is sent here, only your initial submitted thought. |

If we add or change a processor, we'll update this table and, where the
change is material, notify you in-app before it takes effect.

## What we never do

- We never sell your data to third parties.
- We never show your phone number, email, or real name to anyone you're
  matched with — only your chosen username.
- We never use your phone number for marketing calls, WhatsApp messages,
  or anything beyond the one-time verification code and, where legally
  required, safety-related account notices.
- We never use your chat content to train AI models without a separate,
  explicit opt-in.

## Cookies and local storage

We don't use tracking cookies or third-party advertising pixels. We use
your browser's local storage for exactly two things: a random device ID
(to prevent abuse) and a flag marking whether you've seen the app intro
(so it doesn't replay every visit). Clearing your browser's site data
resets both.

## Your rights under DPDP

You can, at any time, from the app's Settings screen:
- **Access** a copy of the data we hold about you.
- **Correct** inaccurate data (e.g. college name, username).
- **Erase** your account and associated data — this is a real, working
  action in the app, not a support-ticket request. Session records tied to
  an active, unresolved report are retained until that report closes, then
  deleted. Hashed phone numbers tied to a suspension are retained per the
  table above even after account deletion, solely to prevent ban evasion.
- **Withdraw consent** at any time, which deletes your account.

To exercise any of these outside the app, contact the Grievance Officer
above.

## International data transfers

Some processors listed above (specifically: Groq) may process data
outside India. Where this happens, we rely on the processor's own
compliance mechanisms and contractual safeguards. We prioritise
India-based processors for anything beyond what's operationally
necessary.

## Children

QuickConnect is restricted to users 18 and older. We do not knowingly
collect data from anyone under 18. If we learn an account belongs to a
minor, it is suspended and the associated data deleted, and we cooperate
with law enforcement where required under applicable law including POCSO.

## Changes to this policy

We'll notify you in-app of material changes before they take effect.

## Contact

[YOUR EMAIL] · [YOUR PHONE]