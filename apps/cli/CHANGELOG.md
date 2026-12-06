# @openworkflow/cli

## 0.6.1

- Add support for `openworkflow` v0.12.0

## 0.6.0

- Add `worker.leaseDurationMs` to configure workflow run leases with
  `openworkflow` v0.11.0 (#878) (thanks @cliftonc!)
- Raise the minimum `openworkflow` version to v0.6.1
- Raise the minimum Node.js version to 22.22

## 0.5.2

- Fix generated worker and dashboard commands missing the custom config path
- Fix broken imports and workflow discovery when the config is in a subdirectory
- Fix init overwriting PostgreSQL URLs set with `export` in `.env`

## 0.5.1

- Telemetry w/ opt-out options: `--no-telemetry`, `DO_NOT_TRACK=1`, or
  `OPENWORKFLOW_TELEMETRY_DISABLED=1`

## 0.5.0

- Add non-interactive initialization with `--backend sqlite|postgres|both --yes`
  and `--skip-install` to generate files without installing dependencies
- Add `--env-file` to init, doctor, worker, and dashboard commands, and load the
  default `.env` from the config directory
- Support tsconfig path aliases when loading config and workflow files (#763)
  (thanks @Andres6936!)
- Check backend connectivity and workflow table access in doctor and worker
  startup
- Fail doctor and worker startup when workflow directories cannot be read, and
  time out doctor checks after 30 seconds
- Fix false duplicate-workflow detection for names or versions containing `@`,
  and fail doctor checks when duplicate workflow identities are found

## 0.4.5

- Fix OpenWorkflow config loading under Bun by disabling native Jiti import
  attempts.

## 0.4.4

- Add support for `openworkflow` v0.9.0

## 0.4.3

- Add a `--port` option to run the dashboard server on a custom port (#357)

## 0.4.2

- Stop the backend at the end of the default `hello-world.run` script template
- Add `openworkflow/backend.db*` to generated `.gitignore` entries for SQLite

## 0.4.1

- Add support for `openworkflow` v0.7.0
- Add `--config <path>` flag to specify a config file (#295)
- Improve database connection and loading error messages (#256)

## 0.4.0

- Remove `ow` alias in favor of `openworkflow`
  - This massively improves the `pnpx` DX (fixes `ERR_PNPM_DLX_MULTIPLE_BINS`)

## 0.3.1

- Exclude test and build files from published package

## 0.3.0

- Update `init` templates to use `openworkflow/postgres` and
  `openworkflow/sqlite`. The CLI no longer installs the legacy backend
  packages.

## 0.2.3

- Ignore `*.run.*` in default generated config
- Add support for ignorePatterns

## 0.2.2

- Generate example run script on `ow init`

## 0.2.1

- `ow init`: Generate a client file to DRY up the client

## 0.2.0

- Add `openworkflow dashboard` command to launch the dashboard

## 0.1.0

- Initial release of the `openworkflow` CLI (alias `ow`).
  - `ow init`: Interactively initializes new projects, configuring the backend
    (SQLite/Postgres) and generating necessary boilerplate.
  - `ow worker start`: Starts a worker process with automatic workflow discovery
    based on `openworkflow.config.ts`.
  - `ow doctor`: Verifies environment configuration, dependencies, and lists
    discovered workflows.
