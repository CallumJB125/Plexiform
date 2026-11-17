# Terminal team metadata v1

Main writes `~/.claude-traffic-light/terminal-team.json` by same-directory atomic
rename (0600 file; newly created parent 0700). Terminal must only read it, never
use it as an authorization or action channel. No account/token unlock is added;
this uses the existing live hub identity lifecycle and passive directory API.

Top-level fields:
- `version`: 1
- `accountEpoch`: random opaque epoch, changes on account/invalidation; not an account ID
- `revision`: increasing process-local write counter
- `producedAt`: Unix milliseconds
- `state`: `connected`, `unknown` (signed out, invalidated or refreshing), `stale` (partial or failed read)
- `readOnly`: true
- `partial`: boolean
- `teams`: at most 4 `{id, name, sessions}` objects

Each session has an opaque process-local HMAC `id`, `participant: {name, self}`,
`provider: {id, label}`, `status`, `bucket`, `project`, `branch`, `observedAt`,
`freshness` (`recent`, `stale`, `unknown`), `ageMs`, and `capabilities`.
Only discovery/telemetry capabilities are true; all interaction capabilities are
false regardless of the underlying share. No task titles, messages, routes,
native session IDs, credentials, device paths or repository identity are copied.
Project and branch are currently null: the directory does not provide verified
metadata for these. No repository equality can be inferred from labels.

Bounded by the existing passive read (including its deadline/cache and membership
filter), plus 4 teams / 200 inputs per team here. The directory repeats explicit
share, team, expiry and revocation checks. Account events clear synchronously;
late reads are generation- and identity-guarded. Each refresh clears the old
snapshot before awaiting remote results; errors retain no old team rows.

Limitations: remote revocations are known only when the existing live hub reports
change or the 30-second refresh observes them. Partial hub reads may be empty
and are marked stale. If main crashes, the on-disk cache remains: readers MUST
age `producedAt` (suggest 90 seconds), reject future/invalid timestamps and unknown
versions, cap file size, treat every string as text (never terminal escape codes),
and hide stale/unknown data as appropriate. An unreadable/unwritable cache is
nonfatal to main; readers must fail closed on absence/read errors. IDs and epochs
are not stable across main restarts.
