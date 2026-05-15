# Census MCP — Deployment Guide

This guide deploys the Census MCP server to AWS so your team can connect from Claude Desktop.

**What gets created:**
- A Docker image repository (ECR)
- A running container on AWS Fargate (ECS)
- A Postgres database (RDS)
- A load balancer (ALB)
- A CloudFront distribution that provides the HTTPS URL

**Monthly cost: ~$30–40**

**Time to deploy: ~30–45 minutes**

---

## Prerequisites

You need these installed on your machine:

1. **AWS CLI** — https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html
2. **Terraform** — https://developer.hashicorp.com/terraform/install
3. **Docker Desktop** — https://www.docker.com/products/docker-desktop/

You also need:
- AWS credentials configured (`aws configure`)
- A free Census API key — https://api.census.gov/data/key_signup.html

---

## Step 1 — Configure your variables

```bash
cd terraform
cp terraform.tfvars.example terraform.tfvars
```

Open `terraform.tfvars` and fill in your values:

```hcl
aws_region     = "us-east-1"
census_api_key = "abc123..."         # your Census API key
mcp_api_key    = "some-long-secret"  # make this up, your team uses it to connect
```

To generate a good random `mcp_api_key`, run:
```bash
openssl rand -hex 32
```

---

## Step 2 — Create the image repository

```bash
cd terraform
terraform init
terraform apply -target=aws_ecr_repository.app
```

Type `yes` when prompted.

Copy the `ecr_repository_url` from the output — you'll need it in Step 3.

---

## Step 3 — Build and push the Docker images

Replace `ECR_URL` with your repository URL from Step 2.
Replace `REGION` with your AWS region (e.g. `us-east-1`).

```bash
# Log in to ECR
aws ecr get-login-password --region REGION | docker login --username AWS --password-stdin ECR_URL

# Build and push the MCP server image
cd mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

# Build and push the DB migration image
cd ../mcp-db
docker build --platform linux/amd64 --target prod -t census-mcp-db .
docker tag census-mcp-db:latest ECR_URL:db-latest
docker push ECR_URL:db-latest
```

---

## Step 4 — Deploy everything

```bash
cd terraform
terraform apply
```

Type `yes` when prompted. This takes about 10–15 minutes.

At the end you'll see something like:
```
mcp_url = "https://abc123xyz.cloudfront.net/mcp"
```

That's the URL your team uses. Save it.

---

## Step 5 — Run the database migration (one time only)

After the first deploy, seed the database with Census geography data.
Copy the command from the Terraform output called `db_migrate_command` and run it:

```bash
aws ecs run-task \
  --cluster census-mcp \
  --task-definition census-mcp-db-migrate \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-xxx],securityGroups=[sg-xxx],assignPublicIp=ENABLED}" \
  --region us-east-1
```

This takes a few minutes. You can watch it finish in:
AWS Console → ECS → Clusters → census-mcp → Tasks

---

## Step 6 — Connect Claude Desktop

Each team member adds this to their Claude Desktop config file.

**Mac:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "census": {
      "type": "http",
      "url": "https://abc123xyz.cloudfront.net/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_API_KEY"
      }
    }
  }
}
```

Replace the URL with your actual CloudFront URL from Step 4.
Replace `YOUR_MCP_API_KEY` with the `mcp_api_key` value from `terraform.tfvars`.

Restart Claude Desktop. The Census tools will appear automatically.

---

## Tearing it down

To shut everything down and stop all charges:

```bash
cd terraform
terraform destroy
```

Type `yes`. Everything gets deleted. To bring it back, start from Step 3.

---

## If something breaks

**Check the logs:**
AWS Console → CloudWatch → Log Management / Log Groups → `/ecs/census-mcp`

**Quick restart:**
```bash
aws ecs update-service --cluster census-mcp --service census-mcp --force-new-deployment --region YOUR_REGION
```

**Nuclear option — redeploy everything:**
```bash
cd terraform
terraform destroy
terraform apply
# then re-run the db migration from Step 5
```

---

## Updating the server

If a new version of the code is released:

```bash
cd mcp-server
docker build --platform linux/amd64 -t census-mcp .
docker tag census-mcp:latest ECR_URL:latest
docker push ECR_URL:latest

aws ecs update-service --cluster census-mcp --service census-mcp --force-new-deployment --region YOUR_REGION
```
