# JSM retirement

Status: **runtime retired 2026-12-01.** JSM is not used and must not be
re-enabled. The portal API is healthy with JSM `not_configured`; web-lead
auto-ticketing is disabled.

The runtime `.env` was cleaned and the API/worker recreated on the portal
droplet. This PR removes the deploy and local-env wiring so a future deploy
cannot repopulate the retired settings.

## Scope of this PR

- Removed the JSM env entries from
  `infra/digitalocean/docker-compose.yml` (API and worker).
- Removed the JSM placeholders from `infra/digitalocean/.env.example` and
  `apps/api/.env.example`.
- Marked `docs/JIRA_JSM_INTEGRATION.md` historical.
- Added the deploy-workflow removal as
  [`JSM_DEPLOY_WORKFLOW.patch`](JSM_DEPLOY_WORKFLOW.patch). The portal GitHub
  App has repository write access but **not `workflows` permission**, so this
  PR cannot modify `.github/workflows/deploy-do.yml`; an agent or owner with
  that permission must apply the patch.

Jira (`JIRA_*`) is **not** removed; it is a separate integration.

## Agent cleanup checklist

The runtime path is closed, and the deploy workflow patch is ready. The
remaining application-code removal is for the follow-up agent:

- [ ] Apply `docs/JSM_DEPLOY_WORKFLOW.patch` with a credential that has
      GitHub `workflows` permission, then confirm the seven JSM entries are
      gone from the job env, forwarded `envs` list and `.env` writer.
- [ ] Remove the JSM env schema/validation from
      `apps/api/src/config/env.ts`.
- [ ] Remove JSM webhook and contact-form auto-ticket handling from
      `apps/api/src/routes/webhooks.ts` and `apps/api/src/routes/public.ts`.
- [ ] Remove `apps/worker/src/tasks/jsm-sync.ts`, its task registration, and
      JSM-specific worker tests.
- [ ] Remove JSM references from `docs/ENVIRONMENT_VARIABLES.md`,
      `docs/GITHUB_SECRETS_AND_VARIABLES_MATRIX.md`, `docs/SECRETS_ROTATION.md`,
      `docs/openapi.yaml` and any remaining JSM docs/audits that claim it is
      live (mark historical rather than rewriting audit history).
- [ ] Remove JSM demo/seed rows from `supabase/seeds/04_test_seed.sql` only
      after confirming no test or demo flow depends on them.
- [ ] Delete the seven `JSM_*` GitHub secrets (owner/admin) before the next
      deploy; this PR stops the workflow reading them, but the secrets should
      not remain as a latent re-enable path.
- [ ] Run typechecks, API/worker tests, web build and the portal health checks.
- [ ] Verify `/health/detail` reports `jsm: {"status":"not_configured"}` and
      the contact form no longer attempts to create a JSM ticket.

## Guardrails

- Do not remove or alter `JIRA_*` without a separate decision.
- Do not re-add JSM env keys “just in case”; the owner confirmed JSM is not
  used.
- Keep historical audit documents as history; add a retired banner rather than
  deleting evidence.
- No customer data or email changes are part of this cleanup.

## Verification for this PR

- No `JSM` references remain in the compose file or local env examples.
- `docs/JSM_DEPLOY_WORKFLOW.patch` applies cleanly to `develop`; it cannot be
  committed from this PR because the app lacks `workflows` permission.
- YAML/Compose syntax remains valid; non-JSM values are unchanged.
- The live runtime was separately verified: API `/health` 200, `/health/detail`
  JSM `not_configured`, web `/login` 200.
