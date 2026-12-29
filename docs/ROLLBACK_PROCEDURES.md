# Rollback Procedures

## 1. Docker Rollback (Automated via workflow_dispatch)

Trigger an automated rollback from GitHub Actions:

1. Navigate to **Actions → deploy-do → Run workflow**
2. Select the branch to run from: `main` for `prod` (a `prod` dispatch from
   any other ref fails closed — BP-P2-006), `develop` for `dev`
3. Set **deploy_target** to `dev` or `prod`
4. Set **rollback_sha** to the 7–40 char lowercase-hex SHA of the previous working commit
5. Run the workflow

The workflow will deploy the images already published under the `rollback_sha` tag. **Builds are skipped when `rollback_sha` is set** (`build-api`/`build-worker`/`build-web` are gated on `rollback_sha == ''`), so the target image tag must already exist in GHCR — otherwise the pull on the droplet fails. Then it SSHes in and runs:

```bash
cd /opt/mct-portal
IMAGE_TAG=<rollback_sha> docker compose -p mct-portal up -d --remove-orphans
```

Health checks run automatically (API, Worker and Web). If any fail, the deploy step fails and previous containers remain running. Note the workflow also runs `git reset --hard origin/<branch>` for the selected `deploy_target`; if the rollback SHA is on a different branch, first merge that SHA into the target branch or cherry-pick it.

## 2. Docker Rollback (Manual - SSH into droplet)

SSH into the droplet and manually set IMAGE_TAG:

```bash
ssh root@<droplet-ip>

# List available image tags on the droplet
docker images --format '{{.Repository}}:{{.Tag}}' | grep mct

# Or pull a specific tag from GHCR
docker login ghcr.io -u <user> --password-stdin < ~/ghcr-token
docker pull ghcr.io/mainecybertech/mainecybertech/mct-api:<sha>
docker pull ghcr.io/mainecybertech/mainecybertech/mct-worker:<sha>
docker pull ghcr.io/mainecybertech/mainecybertech/mct-web:<sha>

# Deploy with the previous SHA
cd /opt/mct-portal
IMAGE_TAG=<previous-sha> docker compose -p mct-portal up -d --remove-orphans

# Verify all containers are healthy
docker compose -p mct-portal ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
# OBS-P2-017: the prod API is served through the web host until the
# api.mainecybertech.com DNS record is repointed; its /health 404s today.
curl -sf https://app.mainecybertech.com/api/v1/store/products
curl -sf https://app.mainecybertech.com/login

# Clean up old images (keep current + rollback target)
docker images --format '{{.Repository}}:{{.Tag}}' | grep mct- | grep -v $(docker inspect --format '{{.Image}}' mct-portal-api-1 | cut -d: -f2) | xargs docker rmi 2>/dev/null || true
```

### Droplet IP lookup

```bash
# Via DO API (requires DO_API_TOKEN)
curl -sf -H "Authorization: Bearer $DO_API_TOKEN" \
  "https://api.digitalocean.com/v2/droplets?page=1&per_page=200" | \
  jq -r --arg name "mct-portal-dev" '[.droplets[] | select(.name==$name)] | sort_by(.created_at) | last | .networks.v4[0].ip_address'

# Via DO Dashboard
# https://cloud.digitalocean.com/droplets → mct-portal-dev / mct-portal-prod
```

## 3. Supabase Rollback

### Deletion semantics: hard delete (no soft-delete columns)

Entity deletes are **hard deletes**. The `deleted_at` / `deleted_by` columns
that migration `5302109_soft_delete.sql` added to `tickets`, `projects` and
`documents` were never written or read by any application path — the DELETE
handlers always removed rows — so migration
`5302432_drop_unused_soft_delete_columns.sql` removed them. The columns were
advertising a tombstone/restore capability the code did not have (audit finding
DATA-P1-003). Recovery of an accidental delete therefore depends on the
mechanisms below (reverse migration, PITR, or an S3 backup restore), not on
in-row tombstones. If soft delete is ever revisited it must be implemented
end-to-end: writes set `deleted_at`/`deleted_by`, every read **and every RLS
policy** filters `deleted_at is null`, and child rows are handled.

### Recovering a deleted organization (ADMIN-P2-002)

`DELETE /api/v1/organizations/:id` is a permanent, cascading hard delete. It
requires the typed organization slug (`{ confirm: true, slug: "<slug>" }`) and
fails closed if the org's `audit_logs` rows cannot first be copied to the
append-only archive — but once it succeeds there is no in-console undo and no
tombstone. Recovery is an operator procedure:

1. Confirm the deletion time and blast radius. The `organization.delete` audit
   event records `metadata.cascade` (memberships/domains/documents/tickets/projects);
   the org's archived audit rows are in `audit_log_archive`.
2. Choose the recovery path:
   - **Within PITR retention (7 days):** follow Option B below to restore the
     project to a point immediately before the delete, then copy the
     organization row and its dependent rows forward. Do not point production
     at the throwaway restore instance permanently.
   - **Beyond PITR:** follow §3a to restore the latest daily dump into a
     throwaway project, then copy the org's rows forward the same way.
3. Re-link storage objects: file storage is not part of the database dump —
   restore the affected prefixes with `scripts/restore-storage.sh` (see
   `storage-restore-test.yml` for the pattern), then re-verify memberships and
   domains for the org.
4. Record the recovery: operator, restore point, and row counts in the incident
   log (`docs/INCIDENT_RESPONSE.md`).

Prevention: the admin console's Danger Zone requires typing the organization
slug, and the API enforces the same typed-slug contract, so a single mistaken
click can no longer delete a tenant.

### Option A: Reverse migration

```bash
# Identify the last migration applied
supabase migration list --project-ref $SUPABASE_PROJECT_REF
# Or: npx supabase migration list --project-ref $SUPABASE_PROJECT_REF

# Write a reverse migration manually
# Create supabase/migrations/<timestamp>_revert_<name>.sql with
# the ALTER TABLE/ALTER POLICY/etc statements that undo the last migration
# Re-run all migrations (including the reverse)
supabase link --project-ref $SUPABASE_PROJECT_REF
supabase db push --project-ref $SUPABASE_PROJECT_REF
```

### Option B: Point-in-Time Recovery (PITR)

Supabase Pro plan includes PITR with 7-day retention:

1. Open **Supabase Dashboard → Database → Backups**
2. Select a restore point before the bad migration
3. Confirm — Supabase creates a new database instance at that point
4. Update `SUPABASE_URL` in the droplet's `/opt/mct-portal/.env`
5. Restart containers: `cd /opt/mct-portal && docker compose -p mct-portal down && docker compose -p mct-portal up -d`

### Option C: Manual SQL undo

```bash
# Connect directly and run SQL
ssh root@<droplet-ip>
docker exec -it mct-portal-api-1 psql $SUPABASE_URL

# Or via Supabase dashboard SQL editor
# Write and execute the reverse DDL/DML manually
```

## 3a. Database restore (from S3 backup) and verification

Use this path for data loss that is beyond the PITR window, or when PITR is not
available. Backups are written by `scripts/backup-database.sh` (daily, via
`.github/workflows/db-backup.yml`).

### Backup location contract (audit DR-P1-002 / IR-P1-005)

Both the write path and every read path resolve the same two variables:

| Variable    | Shape                        | Default                  |
| ----------- | ---------------------------- | ------------------------ |
| `S3_BUCKET` | bucket **name** (no `s3://`) | `mainecybertech-backups` |
| `S3_PREFIX` | key prefix (no leading `/`)  | `database-backups`       |

Object path: `s3://${S3_BUCKET}/${S3_PREFIX}/<file>`. The backup script, backup
workflow, restore-test workflow, storage-backup workflow and
`scripts/restore-database.sh` all use these names. A legacy full-URI
`S3_BACKUP_BUCKET` secret is still accepted for the bucket name and normalised,
but prefer `S3_BUCKET`. When set, `S3_OFFSITE_BUCKET` receives a second copy.

### Restore steps

```bash
# 1. Dry-run: confirm the resolved location and newest object (no restore)
S3_BUCKET=mainecybertech-backups S3_PREFIX=database-backups \
  AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  SUPABASE_DB_URL=postgresql://... ./scripts/restore-database.sh --dry-run

# 2. Restore into a scratch database first where possible; a non-local target
#    is refused unless ALLOW_PROD_RESTORE=yes.
BACKUP_ENCRYPTION_KEY=... ./scripts/restore-database.sh
```

### Restore verification checklist

`.github/workflows/db-restore-test.yml` runs these assertions weekly against the
newest backup into a throwaway Postgres, with floors from
`.github/restore-test-baseline.env`. After any manual restore, confirm the same:

- [ ] `S3_BUCKET`/`S3_PREFIX` resolved to the location the backup wrote to.
- [ ] Public table count ≥ `RESTORE_MIN_TABLES`.
- [ ] `supabase_migrations.schema_migrations` row count ≥ `RESTORE_MIN_MIGRATIONS`.
- [ ] Critical tables (`profiles`, `organizations`, `tickets`, `documents`,
      `audit_logs`) exist and carry rows.
- [ ] Newest `audit_logs` row is within `RESTORE_MAX_DATA_AGE_DAYS` (freshness /
      RPO canary).
- [ ] Tenant-scoped tables still carry `organization_id`.
- [ ] No restored public table has RLS disabled.

A successful `psql` exit is **not** verification. See `docs/RTO_RPO.md` for the
RPO that each method actually supports.

## 3b. Storage restore (uploaded files)

User uploads (`documents`, `avatars`, `logos`) are backed up by
`scripts/backup-storage.sh` via `.github/workflows/storage-backup.yml`.

```bash
# 1. Dry-run: show which objects would be restored
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  ./scripts/restore-storage.sh --dry-run

# 2. Verify the newest archive against its manifest WITHOUT uploading
#    (decrypts when BACKUP_ENCRYPTION_KEY is set; no Supabase creds needed).
#    This is what .github/workflows/storage-restore-test.yml runs weekly.
BACKUP_ENCRYPTION_KEY=... ./scripts/restore-storage.sh --verify-only

# 3. Restore the newest archive (decrypts when BACKUP_ENCRYPTION_KEY is set)
BACKUP_ENCRYPTION_KEY=... ./scripts/restore-storage.sh
```

The restore refuses an archive that does not carry `MANIFEST.txt`, is empty, or
whose extracted file count does not match the manifest's `object_count` — a
partial backup fails instead of silently restoring a subset. Uploads infer a
usable MIME type with `file --mime-type -b` (falling back to
`application/octet-stream`); the archive has no content-type sidecar, so this is
an inference rather than an exact metadata restore.

Storage objects are keyed by path, so a database restore and a storage restore
together restore working `documents.storage_path` links. A DB-only restore
leaves those rows pointing at missing objects — always pair the two.
`.github/workflows/storage-restore-test.yml` exercises the verification weekly
against the newest archive; a green run is the storage-restore exercise
artifact. `scripts/exercise-storage-restore.sh` (run by the validate workflow)
additionally drives `--verify-only` against synthetic valid/corrupt/encrypted
archives on every CI run, so the assertions themselves are exercised even when
no live backup has landed yet (FILE-P3-004). A live dev scratch-bucket recovery
passed on 2026-11-08: `storage-drill/README.txt` was deleted and restored from
the non-empty archive with a matching SHA-256 and `text/plain` content type
([artifact](runbooks/drills/2026-11-08-storage-live-recovery.md)). Production
storage recovery remains open until the prod portal and backup secrets exist.

## 4. Terraform Rollback

### Roll back infrastructure via git revert + a manual apply

`terraform-do.yml` is **manual-dispatch only** — there are no push/PR triggers
(by design; see the header in `.github/workflows/terraform-do.yml`), so a push
neither plans nor applies anything. A manual dispatch plans read-only by
default; apply requires the explicit `apply` input and the protected
`prod-approval`/`dev` environment. Do **not** dispatch apply while the known
state-bucket, secret, SSH/UFW, `.com` DNS, or WireGuard drift blockers in
`infra/terraform/README.md` remain unresolved.

```bash
# On your local machine
cd infra/terraform/digitalocean

# Identify the bad commit
git log --oneline infra/terraform/digitalocean/

# Revert the offending commit (creates a new commit that undoes the changes)
git revert <bad-commit-hash>
git push origin <branch>   # merge it as usual; this does NOT apply Terraform
```

Then dispatch the workflow:

1. **Actions → terraform-do → Run workflow**
2. Select the branch: `main` for prod, `develop` for dev.
3. Leave **apply** off to run a plan only; check the plan output.
4. Re-run with **apply** on to apply the reverted configuration.

The prod apply (`terraform-apply-prod`) runs only from `main`, attaches the
`prod-approval` environment, and waits on `e2e-gate` and `migrate-gate`; the dev
apply (`terraform-apply-dev`) runs from `develop` under the `dev` environment.
The weekly scheduled run is **plan-only**: it stays skipped until the operator
sets the repository variable `TF_DRIFT_PLAN_ENABLED` to `true` (after the
`DO_API_TOKEN` rotation) and fails the run when the plan is non-empty. It never
applies — every apply is the manual dispatch above.

### Roll back a single resource

```bash
# If you need to roll back one resource without reverting the whole commit
cd infra/terraform/digitalocean
terraform plan -var-file=dev.tfvars -target=digitalocean_droplet.mct_portal
terraform apply -var-file=dev.tfvars -target=digitalocean_droplet.mct_portal
```

### Restore previous Terraform state (emergency)

State is stored in DO Spaces (S3-compatible). The names come from
`infra/terraform/digitalocean/env/backend.<env>.hcl`:

| Environment | Bucket                               | Key                                   |
| ----------- | ------------------------------------ | ------------------------------------- |
| dev         | `portal-terraform-state-development` | `digitalocean/dev/terraform.tfstate`  |
| prod        | `portal-terraform-state-production`  | `digitalocean/prod/terraform.tfstate` |

Versioning is **declared** by Terraform
(`digitalocean_spaces_bucket.terraform_state` in `state-bucket.tf`, DR-P2-005)
and intended to cover both state and the `terraform.tfstate.tflock` lock object
(`use_lockfile`), but the declaration/import has **not been verified live**.
The latest Spaces inventory did not list `portal-terraform-state-production`, so
confirm the prod bucket exists and that both buckets have versioning enabled
with a read-only `list-object-versions` check **before** relying on restore or
running any apply. If no versions exist, stop: state protection is a blocker,
not a solved problem.

The scripted procedure (DR-P3-005 / IR-P3-001) wraps the `aws s3api` calls and
refuses to overwrite the live state object without an explicit confirmation:

```bash
# 1. List the previous state versions (read-only)
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  ./scripts/terraform-state-restore.sh --env dev --list

# 2. Non-destructive check: copy the chosen version to a scratch key, then
#    download/inspect it as printed (the live state is untouched)
./scripts/terraform-state-restore.sh --env dev --scratch <VERSION_ID>

# 3. Overwrite the live state object (destructive; requires --yes)
./scripts/terraform-state-restore.sh --env dev --restore <VERSION_ID> --yes

# 4. Verify with a plan-only run before any apply
cd infra/terraform/digitalocean
terraform init -reconfigure -backend-config=env/backend.dev.hcl
terraform plan -var-file=<your-tfvars>
```

The list/scratch/restore behavior and the `--yes` guard are tested in CI
(`scripts/ci/test-terraform-state-restore.sh`). That stub test does not prove
live versioning. The live DO Spaces drill is still an operator action: record it
in [`PLATFORM_FAILURE_RUNBOOKS.md`](PLATFORM_FAILURE_RUNBOOKS.md) §6 before
claiming this path is verified. Restore is itself a state change: take a fresh
read-only backup/version reference and confirm the restored object with a
plan-only run before any apply.

### Resources with `prevent_destroy`

The droplet resource has `prevent_destroy = true`. To replace it:

```bash
terraform plan -var-file=dev.tfvars -destroy -target=digitalocean_droplet.mct_portal
# This will FAIL — remove prevent_destroy temporarily, apply destroy, re-add
```

## 5. Emergency Contacts

| Service  | Issue                  | Action                                                                                          |
| -------- | ---------------------- | ----------------------------------------------------------------------------------------------- |
| API      | Health check failing   | Run Docker rollback (manual or automated); check `docker logs mct-portal-api-1`                 |
| Web      | 502 / page errors      | Run Docker rollback; check `docker logs mct-portal-web-1`                                       |
| Worker   | Not processing jobs    | Restart worker: `docker compose -p mct-portal restart worker`; check Redis connectivity         |
| Redis    | Queue backlog          | Monitor with `docker exec mct-portal-redis-1 redis-cli -a $REDIS_PASSWORD LLEN bullmq:mct:wait` |
| Database | Migration failure      | Apply reverse migration or PITR via Supabase Dashboard                                          |
| DNS      | Resolution failure     | Check Cloudflare dashboard; verify A records point to droplet IP                                |
| TLS      | Certificate expired    | Check Caddy auto-renew: `docker logs mct-portal-caddy-1 --tail 20`                              |
| Droplet  | Out of disk            | SSH in: `df -h`; run `docker system prune -af`; check `/opt/mct-portal`                         |
| CI/CD    | Deploy workflow failed | Restart workflow; if SSH key rotated, update `CI_SSH_PRIVATE_KEY` in GitHub secrets             |

### Prod-approval environment

Every production-mutating job references the `prod-approval` GitHub
environment: the Docker prod deploy (`deploy-do.yml`, `deploy` job), the
Terraform prod apply (`terraform-do.yml`, `terraform-apply-prod`) and prod DB
migrations (`supabase-migrations.yml` on `main`, BP-P3-003). The read-only
`prod` environment is only used by `resolve-ip` / `terraform-plan`.

**Required reviewers are a GitHub repository setting, not workflow code (not configured as of 2026-11-03):**
configure them under Settings → Environments → `prod-approval` → Required
reviewers (add 1+). Until that list is populated there is **no working
manual-approval gate** and a prod deploy (or migration) will start without
pausing. The prod deploy and migration secrets/variables must also be
available to `prod-approval` (scoped to it or repo-wide).

## Deployment Verification

After any rollback, verify:

```bash
# Health endpoint
curl -sf https://api.<domain>/health

# Web app loads
curl -sf -o /dev/null -w "%{http_code}" https://app.<domain>/login

# Worker health
curl -sf http://localhost:3001/health

# All containers running
docker compose -p mct-portal ps --format 'table {{.Name}}\t{{.Status}}'
```
