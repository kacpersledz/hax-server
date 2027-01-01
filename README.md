# hax-server

A HaxBall room hosted through the Headless API, with match statistics and
optional randomized stadium physics.

## Local browser deployment

The image bundles the pinned Playwright Chromium and its OS dependencies.
The Node.js server stays available while idle; Chromium starts when a room is
requested and closes when the room stops, startup fails, or the browser crashes.
No remote browser service or WS_PATH is needed.

For a fresh local deployment, set USERNAME and PASSWORD and run
`docker compose up -d --build`. The admin interface is published on loopback.
The container runs as the node user (UID/GID 1000); before adopting an existing
volume, back it up and verify this user can read and write the database and
backup directory. Do not initialize a replacement database over historical data.

Chromium's internal sandbox is deliberately disabled for this limited-purpose
browser. The accepted trade-off is ordinary Docker isolation with non-root
execution, no added capabilities or custom seccomp policy. Browser compromise
may expose Hax data and credentials within the container. Bridge networking is the default. Actual external WebRTC room joins must be
verified before production activation. No new port forwarding is assumed.

## Releases

The release version is declared in package.json (initially 1.0.0).
Woodpecker runs on pushes to master, publishes the exact version and moving
major image tag, and a dependent deployment workflow requests only hax-server deployment. No Git tags are
required. Bump package.json and package-lock.json together for each new release.
Exact image versions are immutable: retrying the same commit is supported,
but another commit with an already published version is rejected.
Configure trusted Docker volume permission and Push-event registry_username,
registry_password, malina_deploy_api_url and malina_service_token secrets (also allow Manual for deployment).
Use only a Hax-scoped token. Initial bootstrap: publish the image via the master-push publication pipeline before enabling Hax
in Malina. The independent deployment workflow may fail until activation and scope
provisioning. Run deploy-service manually after provisioning. Subsequent master
pushes publish and automatically request deployment in order.
No old Portainer webhook is needed.

## Chat commands

| Command | Description |
| --- | --- |
| `!help` | Show the command list. |
| `!me` | Show your statistics. |
| `!stats [name]` | Show your statistics or another player's statistics. |
| `!rank` | Show the top ten scorers. |
| `!last` | Show the latest recorded match. |
| `!randomize` / `!r` | Randomize the selected stadium's kick strength and ball damping. Admin only; the match must be stopped. |
| `!randomize reset` / `!r reset` | Restore the selected stadium's original physics. Admin only; the match must be stopped. |
| `!randomize info` / `!r info` | Show the selected stadium, kick multiplier, damping, and whether its physics are original or randomized. Available to everyone, including during a match. |

The statistics commands require a validated player auth. Physics changes check
the player's current HaxBall admin flag. A running or paused match counts as
active, so randomization and reset are rejected until the game is stopped.
These commands never stop or restart a match.

## Randomized physics

`!randomize` supports the ten built-in stadiums and the custom `AAAAuto Arena`
(`stadiums/rounded-fast.hbs`). It makes independent, uniform selections from
these discrete values:

| Property | Values |
| --- | --- |
| Kick multiplier | `1.10x`, `1.15x`, `1.20x`, `1.25x`, `1.30x`, `1.35x`, `1.40x` |
| `kickStrength` | `5.5`, `5.75`, `6.0`, `6.25`, `6.5` (multiplier × HaxBall's standard value of `5`) |
| Ball `damping` | `0.985`, `0.9875`, `0.990` |

The server makes a fresh version from the selected stadium's original template
for each randomization. Geometry and other physics stay as authored in that
template. Choosing a stadium manually selects a new base and clears its
randomized status. `!randomize reset` uses HaxBall's built-in stadium reset for
built-in maps and reloads the original `.hbs` file for AAAAuto Arena. An
unsupported custom stadium returns an error instead of using another map's
template. `!randomize info` still shows its name and live ball damping; the
kick multiplier is shown as unknown when HaxBall has not provided a bundled
template for that custom stadium.

When the selected stadium's original physics are confirmed, `!r reset` returns
`✅ Original physics already active.` without calling a setter. If physics are
unknown after a failed or timed-out request, reset still attempts to restore
them.

The Headless API applies stadium setters asynchronously and ignores them while
a game is in progress. Randomize and reset commands therefore wait for
`onStadiumChange` and, when available, the live ball damping to match before
reporting success. If a same-name custom reload does not emit an event, a
change in live damping can confirm the reload; an already-matching damping
value cannot. Requests that receive no confirmation time out as unconfirmed.
If a late or unexpected programmatic stadium callback arrives, `!r info` marks
the current stadium as unknown and `!r`/`!r reset` remain blocked until a
supported stadium is selected manually. A manual selection made while an
operation is pending also leaves the state unknown, since the canceled setter
could still apply afterward. Once no operation is pending, a fresh supported
manual selection restores a known base; a later callback from an abandoned
request will mark the state unknown again.

If a callback could belong either to an abandoned randomization or to a newer
reset for the same stadium and damping, the reset is reported as unconfirmed
and physics remain unknown. A fresh supported manual selection can resynchronize
the base after that ambiguity.

The Headless API reference lists `onStadiumChange` but no method for inspecting
the current stadium, and its event contains only the stadium name and player,
with no request id. When an abandoned request and a newer reset have the same
stadium and damping, the API cannot distinguish their callbacks. The server
keeps physics unknown instead of treating that event as reset confirmation.
HaxBall also provides no getter for player kick strength: the reported
multiplier is the value sent in the stadium payload, not a live readback. See the
[Headless API reference](https://github.com/haxball/haxball-issues/wiki/Headless-Host).

The ten bundled built-in definitions and their source checksums are documented
in [stadiums/builtin/README.md](stadiums/builtin/README.md). They are verified
locally at startup; randomization does not make network requests.

## Competitions

An admin can start a competition with any even number of 2–12 authenticated players in the room. All participants need a valid, unique auth. They are split into equal teams; players who join after the start remain spectators. The default mode is `rematch` and the default planned playing-time budget is 18 minutes.

Use `!comp time <minutes>` to set a positive whole-minute budget while no competition is active. The setting lasts until changed or the room restarts. `!comp mode single` schedules one match per selected team arrangement; `!comp mode rematch` schedules each selected arrangement twice, immediately swapping red and blue for the rematch. The mode and budget can be checked with `!comp status`.

For `N` participants, the room generates `C(N, N/2) / 2` unique balanced arrangements, treating mirrored sides as the same arrangement. Given an effective match time limit of `D` minutes, it plans at most `floor(budget / D)` arrangements in `single` mode or `floor(budget / (2 × D))` in `rematch` mode, capped by the number available. Starting is rejected when the match limit is unavailable, invalid, unlimited, or the budget cannot fit one complete arrangement. The room has no Headless API getter for the configured limit, so the server tracks the value it sets.

When the budget requires selecting only some arrangements, the first is random. The scheduler then greedily chooses arrangements that minimize the incremental sum of squared counts for teammate pairs, randomly breaking score ties. Each arrangement contributes to pairing counts once; a rematch does not count as a new pairing. The initial red/blue orientation of each selected arrangement is randomized. Physics are randomized and confirmed before every match, including rematches, and matches progress automatically.

The budget limits planned regulation playing time. It does not set a deadline: actual elapsed time can be longer because of pauses, setup, or overtime, and an in-progress match or overtime is never interrupted by the budget.

With the default 18-minute budget and three-minute matches:

| Players | Format | Unique arrangements available | `single` matches | `rematch` matches |
| ---: | :---: | ---: | ---: | ---: |
| 2 | 1v1 | 1 | 1 | 2 |
| 4 | 2v2 | 3 | 3 | 6 |
| 6 | 3v3 | 10 | 6 | 6 |
| 8 | 4v4 | 35 | 6 | 6 |
| 10 | 5v5 | 126 | 6 | 6 |
| 12 | 6v6 | 462 | 6 | 6 |

For example, 1v1 has one arrangement, so `rematch` plays two matches with sides swapped. 2v2 can fit all three unique partnerships twice (six matches). 3v3 has ten possible arrangements, so the default budget schedules three arrangements and their rematches (six matches), chosen to spread teammate pairings as evenly as possible.

`!comp status`, `!comp pause`, `!comp resume`, and `!comp stop` provide admin control. Pausing does not stop a match. If a participant leaves or an admin changes teams, the competition pauses; restore the same participants to their teams and use `!comp resume`. Participant matching uses auth, so a reconnect with a new transient player ID can resume the same competition. A match stopped while paused is counted, and the next match starts after resuming. Stopping a match normally counts its current score. `!comp stop` ends the competition without stopping an ongoing match. Additional players may spectate after the competition starts. The competition state is lost on room restart.
