# JSM retirement

Status: **runtime retired 2026-12-01.** JSM is not used and must not be
re-enabled. The portal API is healthy with JSM `not_configured`; web-lead
auto-ticketing is disabled.

The runtime `.env` was cleaned and the API/worker recreated on the portal
droplet. The deploy and local-env wiring is removed, and the application code
no longer reads or calls JSM, so a future deploy cannot repopulate the retired
settings.

## Scope of this PR

- Removed the JSM env entries from
  `infra/digitalocean/docker-compose.yml` (API and worker).
- Removed the JSM placeholders from `infra/digitalocean/.env.example`,
  `apps/api/.env.example` and `apps/worker/.env.example`.
- Removed the JSM env schema keys from `apps/api/src/config/env.ts` and
  `apps/worker/src/env.ts`.
- Removed the JSM webhook handler, contact-form auto-ticketing, HTTP client,
  webhook body cap/schema and the `/webhooks/jsm` OpenAPI operation.
- Removed `apps/worker/src/tasks/jsm-sync.ts`, its registration and the
  JSM-specific tests.
- Removed JSM from the operational docs and local-stack template; dated audit
  and review documents are left as historical evidence.
- Marked `docs/JIRA_JSM_INTEGRATION.md` historical.
- Retained the JSM seed rows because `apps/web/e2e/admin/integration.spec.ts`
  reads the seeded `external_jsm_issue_key` values; they are historical data.
- Added the deploy-workflow removal as
  [`JSM_DEPLOY_WORKFLOW.patch`](JSM_DEPLOY_WORKFLOW.patch). The portal GitHub
  App has repository write access but **not `workflows` permission**, so this
  PR cannot modify `.github/workflows/deploy-do.yml`; an agent or owner with
  that permission must apply the patch. The patch was validated locally with
  `git apply --3way` against the current head, but is not part of the pushed
  commit because the workflow-scoped broker consumer/token is unavailable.

Jira (`JIRA_*`) is **not** removed; it is a separate integration.

## Agent cleanup checklist

The application-code removal is complete. The remaining owner actions are the
workflow patch and secret deletion:

- [ ] Apply `docs/JSM_DEPLOY_WORKFLOW.patch` with a credential that has
      GitHub `workflows` permission, then confirm the seven JSM entries are
      gone from the job env, forwarded `envs` list and `.env` writer.
- [x] Remove the JSM env schema/validation from
      `apps/api/src/config/env.ts`.
- [x] Remove JSM webhook and contact-form auto-ticket handling from
      `apps/api/src/routes/webhooks.ts` and `apps/api/src/routes/public.ts`.
- [x] Remove `apps/worker/src/tasks/jsm-sync.ts`, its task registration, and
      JSM-specific worker tests.
- [x] Remove JSM references from `docs/ENVIRONMENT_VARIABLES.md`,
      `docs/GITHUB_SECRETS_AND_VARIABLES_MATRIX.md`, `docs/SECRETS_ROTATION.md`,
      `docs/openapi.yaml` and the live runbooks. Dated audits/reviews are left
      historical rather than rewritten.
- [x] Checked the JSM demo/seed rows: retained because the admin E2E specs
      depend on the seeded `external_jsm_issue_key` values.
- [ ] Delete the seven `JSM_*` GitHub secrets (owner/admin) before the next
      deploy; this PR stops the workflow reading them, but the secrets should
      not remain as a latent re-enable path. They are owner-only and were not
      touched here.
- [x] Run typechecks, API/worker tests and the web build locally (see
      Verification below).
- [x] `node scripts/check-env-parity.mjs`,
      `node scripts/check-docs-counts.mjs` and
      `node scripts/check-docs-links.mjs` pass.
- [x] Keep `/health/detail` reporting `jsm: {"status":"not_configured"}` (the
      key is retained for response-shape stability) and ensure the contact
      form no longer attempts to create a JSM ticket.

## Guardrails

- Do not remove or alter `JIRA_*` without a separate decision.
- Do not re-add JSM env keys “just in case”; the owner confirmed JSM is not
  used.
- Keep historical audit documents as history; add a retired banner rather than
  deleting evidence.
- No customer data or email changes are part of this cleanup.

## Verification for this PR

- No `JSM` configuration references remain in the compose file, local env
  examples or the API/worker runtime code; the only intentional runtime JSM
  reference is the `/health/detail` `jsm: not_configured` compatibility key.
  Historical `external_jsm_issue_key` ticket data/UI display and seed rows are
  retained for existing data and E2E compatibility.
- `docs/JSM_DEPLOY_WORKFLOW.patch` applies cleanly to the current head with
  `git apply --3way --check`, but is not committed because the workflow-scoped
  broker token/consumer is unavailable. Owner applies it before the next
  deploy.
- YAML/Compose syntax remains valid; non-JSM values are unchanged.
- `pnpm -r --workspace-concurrency=4 run typecheck` passed (sdk, ui, api,
  worker, web).
- `pnpm --filter=api exec jest --runInBand`: 178 suites / 2,067 tests passed.
- `pnpm --filter=worker exec jest --runInBand`: 32 suites / 309 tests passed.
- `pnpm --filter=api lint`, `pnpm --filter=worker lint` and
  `pnpm --filter=web lint` passed with 0 errors (existing `no-explicit-any`
  warnings only).
- `NEXT_PUBLIC_API_URL=http://localhost:4000 pnpm --filter=web build` passed.
- `node scripts/check-env-parity.mjs`, `node scripts/check-docs-counts.mjs` and
  `node scripts/check-docs-links.mjs` passed.
- The live runtime was separately verified: API `/health` 200, `/health/detail`
  JSM `not_configured`, web `/login` 200.
