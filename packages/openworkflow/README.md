# OpenWorkflow

[![npm](https://img.shields.io/npm/v/openworkflow)](https://www.npmjs.com/package/openworkflow)
[![build](https://img.shields.io/github/actions/workflow/status/openworkflowdev/openworkflow/ci.yaml)](https://github.com/openworkflowdev/openworkflow/actions/workflows/ci.yaml)
[![coverage](https://img.shields.io/codecov/c/github/openworkflowdev/openworkflow)](https://codecov.io/github/openworkflowdev/openworkflow)
[![pkg.pr.new](https://pkg.pr.new/badge/openworkflowdev/openworkflow)](https://pkg.pr.new/~/openworkflowdev/openworkflow)

OpenWorkflow is a TypeScript framework for building durable, resumable workflows
that can pause for seconds or months, survive crashes and deploys, and resume
exactly where they left off - all without extra servers to manage.

![OpenWorkflow Dashboard](./apps/docs/assets/dashboard.png)

```ts
import { defineWorkflow } from "openworkflow";

export const sendWelcomeEmail = defineWorkflow(
  { name: "send-welcome-email" },
  async ({ input, step }) => {
    const user = await step.run({ name: "fetch-user" }, async () => {
      return await db.users.findOne({ id: input.userId });
    });

    await step.run({ name: "send-email" }, async () => {
      return await resend.emails.send({
        from: "me@example.com",
        to: user.email,
        replyTo: "me@example.com",
        subject: "Welcome!",
        html: "<h1>Welcome to our app!</h1>",
      });
    });

    await step.run({ name: "mark-welcome-email-sent" }, async () => {
      await db.users.update(input.userId, { welcomeEmailSent: true });
    });

    return { user };
  },
);
```

## Quick Start

```bash
# npm
npx @openworkflow/cli init

# pnpm
pnpx @openworkflow/cli init

# bun
bunx @openworkflow/cli init
```

The CLI will guide you through setup and generate everything you need to get
started.

Alternatively, for unattended setup:

```bash
# SQLite
npx --yes @openworkflow/cli init --backend sqlite --yes

# PostgreSQL
npx --yes @openworkflow/cli init --backend postgres --yes
```

## Documentation

- [Documentation](https://openworkflow.dev/docs)
- [Quick Start Guide](https://openworkflow.dev/docs/quickstart)
- [Core Concepts](https://openworkflow.dev/docs/core-concepts)
- [Advanced Patterns](https://openworkflow.dev/docs/advanced-patterns)
- [Production Checklist](https://openworkflow.dev/docs/production)
- [OpenTelemetry](https://openworkflow.dev/docs/opentelemetry)
- [Custom Backends](https://openworkflow.dev/docs/custom-backends)

## Architecture

Read
[ARCHITECTURE.md](https://github.com/openworkflowdev/openworkflow/blob/main/ARCHITECTURE.md)
for a deep dive into how OpenWorkflow works under the hood.

## Examples

Check out
[examples/](https://github.com/openworkflowdev/openworkflow/tree/main/examples)
for working examples.

## Community Projects

Community members maintain these projects independently of the OpenWorkflow team.

- [openworkflow-drizzle](https://github.com/cliftonc/openworkflow-drizzle) -
  Drizzle ORM backend for PostgreSQL and SQLite
- [openworkflow-graph](https://github.com/cliftonc/openworkflow-graph) -
  Workflow diagrams generated from TypeScript source code

## Contributing

We welcome contributions! Please read
[CONTRIBUTING.md](https://github.com/openworkflowdev/openworkflow/blob/main/CONTRIBUTING.md)
before submitting a pull request.

## Community

- [Discord](https://discord.openworkflow.dev)
- [GitHub Issues](https://github.com/openworkflowdev/openworkflow/issues) -
  Report bugs and request features
- [Roadmap](https://openworkflow.dev/docs/roadmap) - See what's coming next
