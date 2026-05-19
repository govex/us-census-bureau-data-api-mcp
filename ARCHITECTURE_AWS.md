# Census MCP — AWS Architecture

This document explains *why* the Census MCP server is built the way it is on AWS. For *how* to deploy or tear it down, see [DEPLOY_AWS.md](DEPLOY_AWS.md). For local development, see the main [README](README.md).

## Architecture diagram (logical)

```
Client (Claude Desktop, etc.)
        │  HTTPS
        ▼
┌──────────────────────┐
│  CloudFront          │  *.cloudfront.net (free HTTPS, no domain needed)
│  (public)            │  180s origin timeout
└──────────┬───────────┘
           │ HTTP (locked to CloudFront prefix list)
           ▼
┌──────────────────────┐
│  ALB                 │  Internal-only, 2 AZs
│  (private)           │  Health check: GET /health (no auth)
└──────────┬───────────┘
           │
           ▼
┌──────────────────────┐         ┌──────────────────────┐
│  ECS Fargate Service │◄────────│  Secrets Manager     │
│  census-mcp          │         │  DB URL, API keys    │
│  Node.js / TS        │         └──────────────────────┘
│  StreamableHTTP MCP  │
└──────────┬───────────┘
           │ Postgres
           ▼
┌──────────────────────┐
│  RDS Postgres 16     │  Private subnets, 2 AZs
│  t4g.micro, 20 GB    │  Geography metadata
└──────────────────────┘

Out-of-band one-shot task:
┌──────────────────────┐
│  ECS Task            │  Runs once per deploy (15–20 min)
│  census-mcp-db-      │  Seeds all US geography from Census API
│  migrate             │
└──────────────────────┘

Build pipeline:
  docker build → ECR → terraform apply → ECS rolls task
```

---

## TL;DR

Census MCP runs on **ECS Fargate behind an internal ALB, fronted by CloudFront, with RDS Postgres for persistent state**. This costs ~$30–40/mo. Three hard requirements made the higher-cost stack necessary; the rest of the choices fall out of those.

---

## The three constraints that ruled out Lambda

Most MCP servers fit comfortably on Lambda + API Gateway (~$0–2/mo). Census doesn't, because:

### 1. Persistent Postgres connection pool

The server queries cached Census geography data from RDS for fast lookups. Lambda's compute model — short-lived container instances spun up on demand — fights with traditional connection pooling. Each cold start opens new connections; old ones linger until they time out. On a `t4g.micro` RDS instance (~85 max connections), modest concurrent traffic exhausts the pool.

The workaround is **RDS Proxy** at ~$15/mo, but it adds another service to manage and doesn't address the other two constraints below.

### 2. The 15–20 minute DB seed task

First-time setup pulls all US geography (states, counties, places, ZIP codes) from the Census API into RDS. Lambda's hard limits are:

- **15 minutes** absolute maximum execution time
- **29 seconds** when invoked via API Gateway

There's no way to run the seed task on Lambda. Even if we moved seeding off Lambda specifically (e.g., to a Step Function or a manually-triggered ECS task), the rest of the stack would still need its own home.

### 3. Streamable HTTP transport with long-lived connections

The Census MCP uses the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)'s `StreamableHTTPServerTransport`, which expects persistent HTTP connections. API Gateway terminates connections at 29 seconds — fine for short request/response, broken for streaming.

**Lambda Function URLs** support response streaming up to 15 minutes and would have been a viable alternative. However, the architecture notes flag that Function URLs were blocked at the AWS Org level by an SCP on the team's account (403 errors on attempted creation). That's worth re-verifying — if the SCP has been lifted, Function URLs become an option for a future simplification.

---

## So: containers. Why Fargate specifically?

Once Lambda is out, the question becomes which container service. The realistic options:

| Option | Verdict | Reasoning |
|---|---|---|
| **EKS** | ❌ Overkill | $73/mo control plane minimum + node costs. Only worth it if you're already running Kubernetes for other workloads. |
| **EC2** | ⚠️ Cheaper but operationally heavy | ~$5–12/mo for `t4g.small`. Means managing OS patches, Docker daemon, deploys, log shipping. Real ops overhead per server. |
| **App Runner** | ❌ Deprecated | Was the obvious "managed container" choice. No longer accepts new customers as of April 30, 2026. AWS recommends ECS Express Mode as the replacement. |
| **ECS Express Mode** | ❌ Needs a custom domain | The recommended successor to App Runner (GA Nov 2025). Lighter-weight ECS pattern with managed wiring. Blocker: requires a custom domain for HTTPS. |
| **ECS Fargate** | ✅ Chosen | Pay-per-task containers, AWS manages the host, no domain needed (with CloudFront). |

**Why not buy a domain to use ECS Express Mode?** Domain ownership is a separate ops concern — DNS management, certificate renewal, cross-team coordination if the domain is shared. CloudFront's free `*.cloudfront.net` URL gets us HTTPS without any of that. The tradeoff is the rest of the ECS Terraform wiring (~470 lines), which is heavier than Express Mode would be but only has to be written once.

---

## Why ALB + CloudFront together?

ECS Fargate services need a load balancer for health checking and routing. **ALB** is the natural choice. But ALB on its own creates an HTTPS problem:

- ALB supports HTTPS, but only via an ACM-issued certificate
- ACM certificates require a domain you control
- No domain = no HTTPS = won't work for remote MCP clients

**CloudFront** solves this. It provides a free `*.cloudfront.net` URL with HTTPS already provisioned. So the architecture becomes:

```
Client → CloudFront (public HTTPS) → ALB (internal HTTP) → ECS task
```

The ALB security group is locked to AWS's managed `com.amazonaws.global.cloudfront.origin-facing` prefix list — only CloudFront edge IPs can reach it. The ALB has no public DNS exposure. CloudFront is the only entry point.

**Bonus from this setup:**
- CloudFront raises the request timeout from ALB's 60s default to 180s
- CloudFront is a natural attachment point for WAF (not currently deployed but easy to add)
- Geographic distribution + caching available if needed later

---

## Why RDS Postgres?

The server pre-seeds geography metadata so it can do fast local FIPS lookups instead of hitting the Census API for every "what's the code for Philadelphia" question. That data needs:

- Persistence across task restarts
- Real relational query capabilities (geography hierarchies: places within counties within states)
- Standard SQL so migrations work the same locally (Docker Compose Postgres) and in production (RDS)

**Why not DynamoDB?** Cheaper, but a bad fit. Geography lookups are relational ("all counties in state X"), not key-value. Forcing them into DynamoDB means denormalization, secondary indexes, and querying complexity.

**Why not Aurora Serverless v2?** Has a $43/mo minimum at zero load, which would cost more than the entire rest of the stack combined.

**Why `db.t4g.micro`?** Cheapest available instance (~$13/mo), well above the actual load. Burstable CPU is fine because traffic is bursty (lookups during AI assistant queries, idle otherwise).

---

## Why a custom VPC with public + private subnets?

RDS in AWS requires a VPC. Best practice is to put RDS in **private subnets** (no internet route) and public-facing components (ALB) in **public subnets**.

The minimum viable VPC needs:
- ≥2 subnets in different AZs (RDS DB subnet groups require this even for single-AZ deployments)
- ≥2 subnets in different AZs for ALB (ALB has a hard 2-AZ minimum)

Result: 2 public + 2 private subnets across 2 AZs. The VPC is otherwise stock — one Internet Gateway, one NAT Gateway (actually two for HA, one per AZ if cost-optimized to one). Standard pattern.

The ECS tasks themselves run in private subnets and route outbound traffic (e.g., to the Census API) through the NAT Gateway.

---

## Why Secrets Manager (not Parameter Store)?

The container needs three secrets: `DATABASE_URL`, `CENSUS_API_KEY`, `MCP_API_KEY` (currently empty).

Three places to put them:

| Option | Cost | Tradeoff |
|---|---|---|
| Plain env vars in task definition | Free | Secrets visible in CloudWatch, IAM console, anyone with `ecs:DescribeTaskDefinition`. Unacceptable. |
| SSM Parameter Store (SecureString) | Free | Works fine. Marginally less convenient API. |
| Secrets Manager | $0.40/secret/month | Same security model. Better rotation support. |

Secrets Manager was chosen for rotation support and tighter IAM integration. Parameter Store would have been a few dollars cheaper but functionally equivalent.

**Gotcha:** Secrets Manager ARNs have a random suffix (`census-mcp/env-abc123`). The Terraform uses a `data` source to look up the real ARN at apply time, then references it from the task definition. Don't change this to reference the resource ARN directly — IAM policies won't match.

---

## Why two ECR images (server + DB migration)?

There are two task definitions in the cluster:

- **`census-mcp`** — long-running service, runs the MCP server
- **`census-mcp-db-migrate`** — one-shot task, runs DB migrations and seeding

They're built from different Dockerfiles (different entrypoints, different dependency surfaces). Same ECR repository, different image tags (`:latest` and `:db-latest`).

The migration task is **not** part of the ECS service — it's invoked manually with `aws ecs run-task` during deploy. Once it completes, the data persists in RDS and the task isn't needed again unless schemas change.

**Why not bake migration into the server container's startup?** Two reasons:
1. Startup ordering: the server would have to wait for migrations to finish on every cold start, slowing down the rolling deploy.
2. Concurrency: if ECS rolls multiple tasks simultaneously, each one tries to run the same migrations. Migration tools handle this, but it's noisy.

Keeping migration as a separate one-shot task is cleaner.

---

## Things deliberately deferred (and why)

| Decision | Why deferred | Tracked as |
|---|---|---|
| `:latest` image tag instead of git SHA | Works for now; SHA tagging is a planned cleanup | Recommended Fixes (P1) |
| `rds.force_ssl=0` parameter group override | Unblocked initial deploy when the Node `pg` client wasn't configured for SSL. Proper fix is bundling AWS RDS CA bundle in the Docker image. | Recommended Fixes (P2) |
| No WAF | URL obscurity is sufficient for internal use; adding WAF later is straightforward | Recommended Fixes (P2) |
| No CloudWatch alarms beyond container health | None set up yet — first signal of trouble is currently a user complaint | Recommended Fixes (P3) |
| No state locking originally; remote state added May 2026 | Local state worked for a single deployer. Moved to S3 with `use_lockfile` so anyone with access can deploy/destroy. | Done |

---

## The big-picture tradeoff

| | Lambda + API Gateway (DCRegs, OpenContext) | ECS Fargate + CloudFront (Census) |
|---|---|---|
| Cost (light load) | ~$0–2/mo | ~$30–40/mo |
| Cold start | Seconds | None |
| Request timeout | 29s hard cap | 180s |
| Persistent DB | Hard | Native |
| Streaming HTTP | No | Yes |
| Long-running tasks | 15 min max | Unlimited |

For a server that runs occasionally and tolerates cold starts, Lambda is the better default — that's why DCRegs and OpenContext chose it. Census's three constraints (persistent DB, 15–20 min seed, streaming HTTP) made the higher-cost stack necessary.

---

## What would change this design

If any of these become true, the architecture should be revisited:

- **AWS Org SCP blocking Lambda Function URLs is lifted** → Function URLs + Lambda + RDS Proxy might be viable for a cost-reduced rewrite. Not obvious it's worth the rewrite cost, but should at least be evaluated.
- **Team buys/obtains a custom domain** → ECS Express Mode becomes the natural choice. ~40% less Terraform than the current stack.
- **Multiple MCP servers consolidate to one host** → A shared ECS cluster (or a single ALB + multiple target groups) becomes more efficient than per-project clusters.
- **Traffic grows substantially** → Move to multiple Fargate tasks behind the same ALB; switch RDS to a non-burstable instance; add CloudFront caching for popular geographies.

---

## References

- [DEPLOY_AWS.md](DEPLOY_AWS.md) — step-by-step deployment instructions
- [README.md](README.md) — local development setup (upstream)
- AWS App Runner deprecation notice — https://aws.amazon.com/apprunner/
- ECS Express Mode docs — https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-express-mode.html
- MCP TypeScript SDK — https://github.com/modelcontextprotocol/typescript-sdk
