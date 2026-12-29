# Terraform Infrastructure

This directory contains Terraform configurations for the MCT portal infrastructure.

- `digitalocean/` - DigitalOcean infrastructure (active; the AWS root this
  directory once described was removed after the migration to DigitalOcean)

## Required variables and safety blockers

`admin_ip_ranges` (SSH allowlist) has **no default** — SSH is fail-closed. Every
plan/apply must supply it via a tfvars file (e.g. `["203.0.113.0/24"]`). The
`terraform-do` workflow reads it from the `ADMIN_IP_RANGES` GitHub secret and
aborts if it is unset or still contains `0.0.0.0/0` / `::/0`.

`wireguard_allowed_ips` models the live dev firewall's WireGuard UDP/51900 rule
(source CIDRs from the lab/home WAN). It has no permissive default, rejects
`0.0.0.0/0` / `::/0`, and is empty by default for environments without the rule
(prod); `firewall.tf` refuses a dev plan/apply when the list is empty so a plan
cannot silently drop the live dev rule. The workflow reads it from the
`WIREGUARD_ALLOWED_IPS` GitHub secret as a JSON list (for example
`["203.0.113.0/24"]`), writes it to the generated tfvars, and fails the dev
plan/apply if it is missing or empty. The exact live CIDR is not stored in the
repo and must be supplied by the owner; it is a prerequisite, not a reason to
loosen the firewall.

Before any `plan`/`apply`, verify these operator prerequisites (they cannot be
proven or set from repo code):

- **State buckets:** confirm `portal-terraform-state-development` and
  `portal-terraform-state-production` exist, have versioning enabled, and have
  the expected state objects via a read-only Spaces/S3 listing key. The latest
  8-bucket Spaces inventory did **not** list the production bucket, and neither
  bucket's live versioning has been verified. Do not init/plan/apply against
  prod until existence, versioning, and a restore drill are confirmed.
- **`state-bucket.tf` import:** the `import` block runs on the next plan/apply
  and needs Spaces credentials plus the existing bucket. Treat this as a
  blocker until the bucket is verified; do not apply against an unknown bucket.
- **GitHub environment secrets:** populate `DO_API_TOKEN`,
  `DO_SSH_FINGERPRINT`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`,
  `CLOUDFLARE_ZONE_ID_US`, `DO_SPACES_ACCESS_KEY_ID`,
  `DO_SPACES_SECRET_ACCESS_KEY`, `ADMIN_IP_RANGES`, and (for dev)
  `WIREGUARD_ALLOWED_IPS` in the environment the job attaches. The observed
  `prod` / `prod-approval` environments do not carry all required DO/Cloudflare/
  Spaces secret names, and `ADMIN_IP_RANGES` was not observed.
- **Known live drift (resolve before apply, do not paper over):**
  - Live dev firewall allows SSH/22 from the world, while Terraform is
    fail-closed (`admin_ip_ranges`). Do **not** loosen the variable/default or
    add `0.0.0.0/0`; the owner must supply `ADMIN_IP_RANGES` and explicitly
    reconcile the live firewall/UFW (and any CI access path) before applying.
  - `.com` production DNS currently points at Vercel/AWS, not the Terraform
    portal droplet A records. Do not apply production DNS until the owner
    approves that cutover.
  - The live dev firewall's UDP/51900 WireGuard rule is now modeled via
    `wireguard_allowed_ips`; set `WIREGUARD_ALLOWED_IPS` to the current peer
    CIDR(s) before applying so the apply preserves the live-needed rule.

### Validation, drift, and apply gates

- `.github/workflows/terraform-validate.yml` runs on PRs touching
  `infra/terraform/**` and on `workflow_dispatch`: `terraform fmt -check -recursive`,
  `terraform init -backend=false -input=false -lockfile=readonly`, and
  `terraform validate`. It uses no backend, state, credentials, or secrets and
  never plans/applies.
- `.github/workflows/terraform-do.yml` is manual-dispatch only. A dispatch plans
  read-only by default; apply requires the explicit `apply` input plus the
  protected `prod-approval` (prod) / `dev` environments. The weekly scheduled
  run is plan-only, disabled until `TF_DRIFT_PLAN_ENABLED=true`, and fails on a
  non-empty plan; it can never apply.

State locking uses the S3 backend's native `use_lockfile`, which requires
Terraform >= 1.10; the workflows and `scripts/install-terraform.ps1` pin 1.15.9
and `required_version` is `>= 1.15`.

## SSH allowlist changes (UFW drift, INFRA-P3-008)

`admin_ip_ranges` is enforced in two layers with different lifecycles:

- **DigitalOcean cloud firewall** (`firewall.tf`) — authoritative, re-applied on
  every `terraform apply`, so narrowed ranges take effect at the network edge
  immediately.
- **Droplet UFW** (`cloud-init.yml`) — seeded **once at first boot**; the
  droplet resource ignores `user_data` changes, so a later narrowing leaves the
  old `ufw allow from ...` rules in place (unreachable from outside because the
  cloud firewall blocks them, but stale defense-in-depth).

After narrowing `admin_ip_ranges` (and applying), refresh UFW on each droplet.
Run this over the DO console if your own address is being removed:

```sh
# On the droplet (root)
ufw status numbered          # review the stale rules first
ufw --force reset            # disables + clears all rules (SSH stays up)
ufw default deny incoming
ufw default allow outgoing
ufw allow 80/tcp
ufw allow 443/tcp
# Re-add every CIDR in the CURRENT admin_ip_ranges (no 0.0.0.0/0):
ufw allow from <cidr> to any port 22 proto tcp
ufw --force enable
ufw status verbose           # confirm only the current allowlist remains
```

Never open port 2376 (unauthenticated Docker daemon TCP); the cloud firewall
and UFW both keep it closed.

## State restore

State is stored in DO Spaces at `digitalocean/<env>/terraform.tfstate`
(`portal-terraform-state-development` / `portal-terraform-state-production`).
`use_lockfile = true` and the `versioning { enabled = true }` resource in
`state-bucket.tf` are **declared in code**, not yet verified live; the
production bucket's existence itself is unverified. Do not assume previous
versions exist until a read-only `list-object-versions` check succeeds.

The emergency state-restore procedure (versioned object copy + plan-only
verification) lives in `docs/ROLLBACK_PROCEDURES.md` §4 and is scripted in
`scripts/terraform-state-restore.sh` (`--list`, `--restore <VERSION_ID>`,
`--scratch`). The script is exercised by
`scripts/ci/test-terraform-state-restore.sh`; the live DO Spaces drill remains
an operator action recorded in `docs/PLATFORM_FAILURE_RUNBOOKS.md` §6. Run
`--list` first (read-only) with a least-privilege Spaces key; if no versions
are returned, stop and treat state protection as a blocker.
