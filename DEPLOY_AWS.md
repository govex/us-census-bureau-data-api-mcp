# Census MCP — Deployment Guide

This guide deploys the Census MCP server to AWS so your team can connect from Claude Desktop.

**What gets created:**
- ECR — Docker image repository
- ECS Fargate — runs the MCP server container (plain ECS, not ECS Express Mode — see gotchas)
- RDS Postgres — stores Census geography/metadata
- ALB — load balancer (internal only, not public-facing)
- CloudFront — sits in front of the ALB, provides the public HTTPS URL with no domain needed

**Monthly cost: ~$30–40**

**Time to deploy: ~45–60 minutes**

---

## Prerequisites

Install these before starting:
1. **AWS CLI** — https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html
2. **Terraform** — https://developer.hashicorp.com/terraform/install
3. **Docker Desktop** — https://www.docker.com/products/docker-desktop/

Also needed:
- AWS credentials configured (`aws configure`)
- A free Census API key — https://api.census.gov/data/key_signup.html

**About the Census API key:** The server uses one shared key for all team members, whoever deploys owns it. If you need to rotate it, update `census_api_key` in `terraform.tfvars` and run `terraform apply` (updates the secret) then force a redeploy.

---

## Step 1 — Configure your variables

```bash
cd terraform
cp terraform.tfvars.example terraform.tfvars
```

Open `terraform.tfvars` and fill in:

```hcl
aws_region     = "us-east-1"
census_api_key = "abc123..."   # your Census API key
mcp_api_key    = ""            # leave empty — Claude Desktop UI doesn't support auth headers
```

---

## Step 2 — Create the image repository

```bash
cd terraform
terraform init
terraform apply -target=aws_ecr_repository.app
```

Type `yes`. Copy the `ecr_repository_url` from the output.

---

## Step 3 — Build and push Docker images

Replace `ECR_URL` with your repository URL. Replace `REGION` with your region.

```bash
# Log in to ECR
aws ecr get-login-password --region REGION | docker login --username AWS --password-stdin ECR_URL

# MCP server image
cd mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

# DB migration image
cd ../mcp-db
docker build --platform linux/amd64 --target prod -t census-mcp-db .
docker tag census-mcp-db:latest ECR_URL:db-latest
docker push ECR_URL:db-latest
```

**Important:** Push images BEFORE running `terraform apply` or ECS will fail trying to pull a missing image.

---

## Step 4 — Deploy everything

```bash
cd terraform
terraform apply
```

Type `yes`. Takes 10–15 minutes. At the end you'll see:

```
mcp_url = "https://abc123.cloudfront.net/mcp"
```

Save that URL — it's what your team uses.

**Note:** CloudFront can take an extra 5–10 minutes to fully propagate after Terraform finishes. If the health check fails immediately, wait and try again.

---

## Step 5 — Run the database migration (one time only)

Copy the `db_migrate_command` from the Terraform output and run it:

```bash
aws ecs run-task \
  --cluster census-mcp \
  --task-definition census-mcp-db-migrate \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-xxx],securityGroups=[sg-xxx],assignPublicIp=ENABLED}" \
  --region us-east-1
```

Watch it in AWS Console → ECS → Clusters → census-mcp → Tasks tab.

**This takes 15–20 minutes** — it's seeding geography data for the entire US (states, counties, places, zip codes) from the Census API. Wait for exit code 0.

If it fails, check logs:
```bash
aws logs get-log-events \
  --log-group-name /ecs/census-mcp \
  --log-stream-name db-migrate/census-mcp-db-migrate/TASK_ID \
  --region us-east-1 \
  --output text --query 'events[-10:].message'
```

---

## Step 6 — Test the server

```bash
curl -X POST https://YOUR_CLOUDFRONT_URL/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

Should return a list of 5 Census tools.

---

## Step 7 — Connect Claude Desktop

**Via UI:** Go to Settings → Integrations, add the CloudFront URL. No auth needed.

**Via config file (if UI doesn't work):**

Mac: `~/Library/Application Support/Claude/claude_desktop_config.json`
Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add inside the existing JSON:
```json
"mcpServers": {
  "census": {
    "type": "http",
    "url": "https://YOUR_CLOUDFRONT_URL/mcp"
  }
}
```

Restart Claude Desktop fully (Cmd+Q, not just close window).

---

## Tearing it down

```bash
# First delete ECR images manually (Terraform can't delete a non-empty repo)
aws ecr delete-repository --repository-name census-mcp --force --region us-east-1

cd terraform
terraform destroy
```

Type `yes`. Everything deleted, billing stops.

To redeploy: start from Step 2.

---

## Updating the server

If code changes are made:

```bash
# Rebuild and push new image
cd mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

# Force ECS to pull new image
aws ecs update-service --cluster census-mcp --service census-mcp --force-new-deployment --region us-east-1 --output text --query 'service.serviceName'
```

Note: ECS caches image digests. If the new image isn't being picked up, register a new task definition revision:
```bash
aws ecs register-task-definition \
  --cli-input-json "$(aws ecs describe-task-definition --task-definition census-mcp --region us-east-1 --query 'taskDefinition' --output json | python3 -c "import json,sys; td=json.load(sys.stdin); [td.pop(k,None) for k in ['taskDefinitionArn','revision','status','requiresAttributes','compatibilities','registeredAt','registeredBy']]; print(json.dumps(td))")" \
  --region us-east-1 --query 'taskDefinition.taskDefinitionArn' --output text
```

Then update the service to use the new revision.

---

## If something breaks

**Check logs:**
```bash
aws logs get-log-events \
  --log-group-name /ecs/census-mcp \
  --log-stream-name ecs/census-mcp/TASK_ID \
  --region us-east-1 \
  --output text --query 'events[-20:].message'
```

**Quick restart:**
```bash
aws ecs update-service --cluster census-mcp --service census-mcp --force-new-deployment --region us-east-1 --output text --query 'service.serviceName'
```

**Nuclear option:**
```bash
aws ecr delete-repository --repository-name census-mcp --force --region us-east-1
cd terraform && terraform destroy
# then redeploy from Step 2
```

---

## Known gotchas

- **ECR must have images before `terraform apply`** — ECS tries to pull on startup and loops if missing. Push images first.
- **ECR needs `force_delete = true`** — otherwise `terraform destroy` fails on a non-empty repo. Already set in `main.tf`.
- **RDS Postgres 16 forces SSL by default** — handled via parameter group setting `rds.force_ssl=0` in `main.tf`. Don't remove it.
- **Secrets Manager ARN has a random suffix** — e.g. `census-mcp/env-abc123`. The Terraform uses a data source to look up the real ARN. Don't change the `valueFrom` references to use the resource ARN directly.
- **Health check must be before auth middleware** — the ALB health check doesn't send auth headers. Already fixed in `index.ts`.
- **CloudFront has a 180s timeout** — Census API calls are fast so this isn't an issue, but worth knowing.
- **Claude Desktop UI connector doesn't support custom auth headers** — that's why `mcp_api_key` is left empty. The random CloudFront URL is obscure enough for internal use.
- **App Runner no longer available** to new customers as of April 2026. ECS Express Mode, but may need a domain, so used ECS + CloudFront.
- **DB migration takes 15–20 minutes** — it's seeding all US geography from the Census API. Don't cancel it early.
