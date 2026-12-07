# OPL Flow Brand Assets

`opl-flow-logo.png` and `opl-flow-logo-dark.png` are the OPL Liquid Glass v1.1
product marks. `opl-flow-coordination.png` and `opl-flow-coordination-dark.png`
are the dual-theme public coordination diagrams used by both repository READMEs
and the `gaofeng21cn` profile overview.

The [Flow whitepaper](../../docs/whitepapers/opl-flow-whitepaper.md) owns the
product model; [workflow architecture](../../docs/reusable-workflow-architecture.md)
and [Fleet architecture](../../docs/opl-fleet-architecture.md) own technical
boundaries. The diagram presents Router, Worker (`Codex · Antigravity`), Ledger,
and OPL Fleet as four responsibilities: local execution is the primary path,
Ledger preserves ongoing work, Human Views project readable state, and Fleet
provides leased execution capacity when needed.

Maintain the PNG pair via the programmatic Liquid Glass schematic generator and
export the profile repository's WebP pair from the same masters:

```bash
cwebp -q 92 -m 6 assets/branding/opl-flow-coordination.png \
  -o ../gaofeng21cn/assets/branding/opl-flow-coordination.webp
cwebp -q 92 -m 6 assets/branding/opl-flow-coordination-dark.png \
  -o ../gaofeng21cn/assets/branding/opl-flow-coordination-dark.webp
```
