# version: 1
#
# agency — multiple client workspaces share this machine. This pack denies
# the risks every client shares (a secret file, a command that actually ships
# something to production) and leaves per-client approval ROUTING to the
# operator's own `policy.approvers` (2.43, docs/plans/2026-09-17-p4-approver-scope.md,
# home-only) — Cedar compiles to Rule[] only and has no way to express an
# approver scope, so that part cannot live in this file (see the README).

# Any client's secret file.
forbid (principal, action == Action::"Write", resource) when { context.file_path like "*.env*" };
forbid (principal, action == Action::"Edit", resource) when { context.file_path like "*.env*" };

# Commands that actually ship a client's site or app.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*vercel*--prod*" || context.command like "*netlify deploy*--prod*" || context.command like "*pm2 deploy*production*" || context.command like "*git push*production*" };
