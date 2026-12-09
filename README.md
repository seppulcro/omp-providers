# omp-providers

An [omp](https://omp.sh) plugin that adds a widget below the prompt: one row per provider you have set up,
with its role, what it's doing right now, its quota windows, and its share of the work.

```
✻ Claude ▶ Opus 5.5 main     │ ○         │ 5h ━━━━━━━━──── 52% ↻ 4:01 │ 7d ━━━━─────── 41% ↻ 2d 4h │ Σ 63%
K Kimi   ▶ K3.1 Pro delegate │ ⠹ 0:42 ×3 │ 5h ━━━━━━━━━━━─ 97% ↻ 2:31 │ mo ━━─────────── 24% ↻ 9d 2h │ Σ 37%
         ├─ Scout            │ ⠹ grep    │ Finding callers             │ 0:03 / 1:12
```

![omp-providers widget: Claude main and Kimi delegate rows with live activity and quota bars](docs/widget.png)

## Install

```sh
omp plugin install github:seppulcro/omp-providers
```

Restart omp to load it.

## What each row shows

| Part | Meaning |
|---|---|
| Chip | Provider logo and name, in the provider's colour |
| Model and role | `main` is the session model (follows `/model`), `delegate` is the `@delegate` model role subagents run on, `available` is any other provider with usage data |
| `○` / spinner | Idle, or working with elapsed time; `×N` is the number of subagents running on the delegate |
| Quota bars | Each quota window (`5h`, `7d`, `mo`) with percent used: green below 50%, yellow below 80%, red above |
| `↻` | Time until that window resets |
| `Σ` | Share of model turns over the last 5 hours |
| Agent rows | Under each provider: every agent running on it, its current tool, the tool call's intent, and step / total time |

The widget uses the full terminal width and the bars stretch to fill it. On narrow terminals it drops the
reset times and the work column, then collapses to logo, model, state and the first quota.

## Settings

Shown in `/extensions` and with `omp plugin config list omp-providers`. Change one with
`omp plugin config set omp-providers <key> <value>`, then restart omp.

| Key | Default | Description |
|---|---|---|
| `agentsShortcut` | `ctrl+alt+p` | Shows or hides the agent rows |
| `agents` | `expanded` | Whether agent rows start shown (`expanded`) or hidden (`collapsed`) |

Quotas refresh at omp's own `usage.refreshInterval` setting.

## Data sources

Everything comes from the running session, with no subprocesses:

- Quotas: omp's usage cache, the same reports `/usage` shows (`ctx.modelRegistry.authStorage.usage.reports()`).
- Roles: `ctx.models.current()` and `ctx.models.resolve("@delegate")`.
- Activity: session events (`agent_start`/`agent_end`, `tool_execution_start`/`end`, `turn_end`).

`authStorage.usage.reports()` is not part of omp's documented extension API, so an omp update could change it.
If it stops working, the widget keeps the last quotas it had.

## Notes

- Brand logos and colours are built in for Anthropic (Claude) and Kimi. Other providers get a plain chip.
- The logos are glyphs from [Omarchy](https://omarchy.org)'s `omarchy.ttf` icon font. Without that font
  they show as boxes or other glyphs.
- The work share counts turns from the current omp process (seeded from the session's history), so work
  done before a restart in other sessions isn't counted.
