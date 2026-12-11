# Ruthless Foreman: agent progress supervision

![Ruthless Foreman preview](preview.svg)

## Usage

`foreman status` prints one line per agent; `foreman detail id=<id>` shows timings;
`foreman nudge id=<id> text="..."` queues a reminder for a stuck agent;
`foreman shake id=<id>` fires the visual whip only (no message).

The panel lives in the shell overlay: click any row to whip it, drag the title bar
to move it (position is remembered), double-click the title bar to reset.

## Config

`watchIntervalMs` (5000), `toolStallMs` (180000), `thinkStallMs` (240000),
`alertCooldownMs`, `alertChannel` (`toast` / `none`), `hideEnded`, `keepEnded`,
`allowNudge`, `nudgeCooldownMs`, `enabled`.

## Safety boundaries

- Read-only observation: the plugin subscribes to session events and never mutates
  agent state. The only write path is an explicit nudge, which is injected as one
  user message through `agent/pre-step` and is one-shot.
- Nothing leaves the machine: records live in memory, notifications use the local
  desktop-kit channel.

## Known limits

- The ledger is in-memory: reloading the plugin clears statistics.
- Stall detection is heuristic (tool/thinking silence thresholds), so a legitimately
  slow call can look stalled if thresholds are lowered too far.
- The optional toast channel requires `@local/dsh-desktop-kit`; without it alerts
  fall back to the log.

## Language and localisation

Panel strings go through the client `ctx.locale.register` (25 keys, zh + en), so they follow
the UI language.

Host-side text (tool results, desktop notifications, health-check output) has no locale
service, so:

1. the panel reports its active locale on every hello (`&locale=`);
2. the host picks **config `locale` > reported locale > system language**, falling back to
   English for anything non-Chinese;
3. dictionaries live in `lib/i18n.js` with one key set per language, and
   `test/i18n.test.mjs` fails when the two drift apart;
4. with no panel open (pure CLI use) the system language decides.

Force a language with `locale: 'zh'` or `locale: 'en'`.
