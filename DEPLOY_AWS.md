# Census MCP — AWS Deployment Guide

This guide deploys the Census MCP server to AWS so a team can connect from any MCP client that supports HTTP transport.

> **For local development**, see the main [README](README.md). This document only covers AWS deployment of the remote-HTTP version of the server.

**What gets created:**
- ECR — Docker image repository
- ECS Fargate — runs the MCP server container (plain ECS, not ECS Express Mode — see gotchas)
- RDS Postgres — stores Census geography/metadata
- ALB — load balancer (internal only, not public-facing)
- CloudFront — sits in front of the ALB, provides the public HTTPS URL with no domain needed
- S3 — Terraform state backend (one-time bootstrap, see Step 0)

**Monthly cost:** ~$30–40 (Fargate ~$9, RDS `t4g.micro` ~$13, ALB ~$16, CloudFront / Secrets ~$1–2)

**Time to deploy:** ~45–60 minutes (first time, including DB migration)

**Who can deploy/destroy:** Anyone with AWS credentials for the target account and IAM permissions to read/write the Terraform state bucket plus manage Lambda/ECS/RDS/VPC/CloudFront/IAM/Secrets Manager. Terraform state is shared in S3, so the deployer does not need to be the original creator.

---

## Prerequisites

Install these before starting:
1. **AWS CLI** — https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html
2. **Terraform 1.10+** — https://developer.hashicorp.com/terraform/install (1.10 required for native S3 state locking)
3. **Docker Desktop** — https://www.docker.com/products/docker-desktop/

Also needed:
- AWS credentials configured (`aws configure`) and pointing at the right account — verify with `aws sts get-caller-identity`
- A free Census Bureau API key — https://api.census.gov/data/key_signup.html

**About the Census API key:** The server uses one shared key for all client connections. Whoever deploys provides it. To rotate, update `census_api_key` in `terraform.tfvars`, run `terraform apply` to update the secret, then force an ECS redeploy.

---

## Step 0 — One-time state bucket bootstrap (first deploy of this project to a given AWS account only)

Terraform state lives in S3 so it can be shared across the team. The bucket has to exist before `terraform init` will work.

**Skip this step if the bucket already exists.** Check with:

```bash
aws s3 ls | grep census-mcp-tf-state
```

If the bucket is listed, jump to Step 1.

Otherwise, create it:

```bash
# Bucket names are globally unique across AWS. Pick a name and use it consistently;
# the default in main.tf is `census-mcp-tf-state`. If that's taken or you want to
# scope by org, use something like `<org>-census-mcp-tf-state`.
BUCKET=census-mcp-tf-state

aws s3api create-bucket \
  --bucket "$BUCKET" \
  --region us-east-1

aws s3api put-bucket-versioning \
  --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled

aws s3api put-public-access-block \
  --bucket "$BUCKET" \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

aws s3api put-bucket-encryption \
  --bucket "$BUCKET" \
  --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
```

If you used a name other than `census-mcp-tf-state`, update the `backend "s3"` block in `terraform/main.tf` to match.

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
mcp_api_key    = ""            # leave empty — Claude Desktop UI doesn't support auth headers (see gotchas)
```

Then initialize Terraform — this pulls down shared state from S3:

```bash
terraform init
```

If you get an `AccessDenied` error here, your AWS identity can't read the state bucket. See [Team access](#team-access-govex-only) below.

---

## Step 2 — Create the image repository

```bash
terraform apply -target=aws_ecr_repository.app
```

Type `yes`. Copy the `ecr_repository_url` from the output — you'll need it in Step 3.

---

## Step 3 — Build and push Docker images

Replace `ECR_URL` with your repository URL from Step 2 and `REGION` with your AWS region.

```bash
# Log in to ECR
aws ecr get-login-password --region REGION | docker login --username AWS --password-stdin ECR_URL

# MCP server image
cd ../mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

# DB migration image
cd ../mcp-db
docker build --platform linux/amd64 --target prod -t census-mcp-db .
docker tag census-mcp-db:latest ECR_URL:db-latest
docker push ECR_URL:db-latest
```

> **Important:** Push images BEFORE running the next `terraform apply`. ECS tries to pull on task startup and crash-loops if the image isn't there.

> **About `:latest`:** This guide uses `:latest` for simplicity. A future improvement is to tag images by git SHA so rollbacks are cleaner and ECS digest caching can't bite you. See "Known gotchas" below.

---

## Step 4 — Deploy everything else

```bash
cd ../terraform
terraform apply
```

Type `yes`. Takes 10–15 minutes (RDS provisioning is the slow part). At the end:

```
mcp_url = "https://abc123.cloudfront.net/mcp"
```

Save that URL — it's what your team uses.

> **Note:** CloudFront can take an extra 5–10 minutes to propagate after Terraform finishes. If the health check fails right away, wait and retry.

---

## Step 5 — Run the database migration (one time per deploy)

Copy the `db_migrate_command` from the Terraform output and run it. It will look like:

```bash
aws ecs run-task \
  --cluster census-mcp \
  --task-definition census-mcp-db-migrate \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-xxx],securityGroups=[sg-xxx],assignPublicIp=ENABLED}" \
  --region us-east-1
```

Watch it in AWS Console → ECS → Clusters → census-mcp → Tasks tab.

**This takes 15–20 minutes** — it seeds geography data for the entire US (states, counties, places, ZIP codes) from the Census API. Wait for exit code 0. Don't cancel it.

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

Should return a JSON list of 5 Census tools.

---

## Step 7 — Connect Claude Desktop

**Via UI:** Settings → Integrations → add the CloudFront URL. No auth needed.

**Via config file (if UI fails):**

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add inside the existing JSON:

```json
"mcpServers": {
  "census": {
    "type": "http",
    "url": "https://YOUR_CLOUDFRONT_URL/mcp"
  }
}
```

Restart Claude Desktop fully (Cmd+Q, not just closing the window).

---

## Updating the server

```bash
# Rebuild and push new image
cd mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

# Force ECS to pull new image
aws ecs update-service \
  --cluster census-mcp \
  --service census-mcp \
  --force-new-deployment \
  --region us-east-1 \
  --output text --query 'service.serviceName'
```

If the new image isn't being picked up (ECS sometimes caches image digests), register a new task definition revision:

```bash
aws ecs register-task-definition \
  --cli-input-json "$(aws ecs describe-task-definition --task-definition census-mcp --region us-east-1 --query 'taskDefinition' --output json | python3 -c "import json,sys; td=json.load(sys.stdin); [td.pop(k,None) for k in ['taskDefinitionArn','revision','status','requiresAttributes','compatibilities','registeredAt','registeredBy']]; print(json.dumps(td))")" \
  --region us-east-1 --query 'taskDefinition.taskDefinitionArn' --output text
```

Then `aws ecs update-service ...` again to use the new revision.

> **Planned improvement:** This whole dance goes away once images are tagged by git SHA (Terraform passes the tag as a variable, every deploy creates a new task definition revision automatically). Tracked as a known cleanup.

---

## Tearing it down

```bash
# Delete ECR images first — Terraform can't delete a non-empty repo even with force_delete
# (this command also deletes the repo, which Terraform will recreate or skip cleanly)
aws ecr delete-repository --repository-name census-mcp --force --region us-east-1

cd terraform
terraform init    # pulls state from S3 if you don't have it locally yet
terraform destroy
```

Type `yes`. Everything is deleted and billing stops.

**Note:** Terraform state in the S3 bucket survives `terraform destroy` (the destroy only removes resources Terraform manages — the state bucket was created out-of-band in Step 0). To fully clean up, delete the state bucket manually after destroy:

```bash
aws s3 rm s3://census-mcp-tf-state --recursive
aws s3api delete-bucket --bucket census-mcp-tf-state
```

To redeploy after teardown: start from Step 1 (the state bucket from Step 0 can be reused).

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
aws ecs update-service \
  --cluster census-mcp \
  --service census-mcp \
  --force-new-deployment \
  --region us-east-1
```

**Nuclear option:**

```bash
aws ecr delete-repository --repository-name census-mcp --force --region us-east-1
cd terraform && terraform destroy
# Then redeploy from Step 1
```

---

## Operational gotchas

- **Push images to ECR before `terraform apply`** — ECS crash-loops on missing images. The Terraform doesn't enforce this ordering, so it's on you.
- **ECR `force_delete = true` is set in main.tf** — without it, `terraform destroy` fails on a non-empty repo. The teardown step also runs `aws ecr delete-repository --force` as belt-and-suspenders.
- **Claude Desktop UI connector doesn't support custom auth headers** — that's why `mcp_api_key` is empty. The CloudFront URL is obscure but not secret; treat as internal-but-public. For real auth, could use `npx mcp-remote` as a stdio bridge.

For why the architecture looks the way it does (the longer-form gotchas about RDS SSL, ALB health check auth, image tagging, etc.), see [ARCHITECTURE_AWS.md](ARCHITECTURE_AWS.md).

---

## Team access (Govex-specific)

> The rest of this document is general — anyone with a suitable AWS account can use it. This section is specific to the Govex deployment of Census MCP.

The Govex deployment of Census MCP lives in the Govex AWS account. Team members access it via the **`Govex_Analytics`** IAM group, which has:

- Read/write access to `s3://census-mcp-tf-state` (Terraform state bucket for DCRegs, OpenContext, and Census MCPs)
- Permissions to manage the underlying AWS resources (Lambda, ECS, RDS, etc.)

**To get access**, ask an existing group member to add you:

```bash
aws iam add-user-to-group --group-name Govex_Analytics --user-name 
```

If you cloned this repo before the state migration to S3 (May 2026), delete any local `terraform/terraform.tfstate` file and run `terraform init` to pull the shared state from S3.

The deployed Census MCP URL and other operational details (owner, on-call, last deploy SHA) are tracked in the internal MCP servers registry in the **AI & Data Products** shared Google Drive folder. Ask in the team channel if you can't find it.