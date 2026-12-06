# @openworkflow/dashboard

## 0.1.13

- Filter runs by status and exact workflow name (#900)
- Add an optional idempotency key when creating a run and show it in the run
  details (#901)

## 0.1.12

- Add schedule creation, editing, pausing, resuming, and deletion, with schedule
  details and links from scheduled runs (#895)
- Recover from empty pages in the runs and schedules lists
- Fix workflow configuration loading in the production dashboard
- Update TanStack dependencies (#896)

## 0.1.11

- Add full and from-step reruns for finished workflows, reusing successful
  results recorded before the selected step (#624) (thanks @vudc!)
- Fix duration formatting when rounded seconds roll over into the next minute
  (#827) (thanks @arloives!)
- Raise the minimum Node.js version to 22.22

## 0.1.10

- Fix transient invalid step selections when pages change or steps disappear,
  while preserving the selected step across polling updates

## 0.1.9

- Add workflow signals support

## 0.1.8

- Add pagination to runs and step attempts, including conditional pagination
  controls
- Redesign the run details page
- Add Monaco-based JSON viewing and input experiences
- Improve dashboard layout and spacing, including mobile refinements
- Make status colors consistent
- Move sleeping-to-running status handling to the backend
- Add color to workflow stats cards (#314)
- Update TanStack dependencies (#352, #354, #361)

## 0.1.7

- Add child workflow visibility in run list and run details (#342)
- Treat legacy `sleeping` runs as `running` in dashboard status displays (#347)
- Merge legacy `sleeping` counts into `running` Prometheus metrics

## 0.1.6

- Switch to global backend run stats
- Add Prometheus `/metrics` endpoint

## 0.1.5

- Add button to cancel run (thanks @octoper!)

## 0.1.4

- Add create run form
- Improve workflow stats layout

## 0.1.3

- Add real-time polling to dashboard (#272) (thanks @szokeptr!)

## 0.1.2

- Suggest npx CLI command

## 0.1.1

- Update dependencies

## 0.1.0

- Initial release
