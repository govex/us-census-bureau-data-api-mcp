resource "aws_ecs_task_definition" "db_migrate" {
  family                   = "${local.name}-db-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([{
    name      = "${local.name}-db-migrate"
    image     = "${aws_ecr_repository.app.repository_url}:db-latest"
    essential = true

    command = ["sh", "-c", "npm run migrate:up && npm run seed"]

    environment = []

    secrets = [
      { name = "DATABASE_URL", valueFrom = "${data.aws_secretsmanager_secret.app.arn}:DATABASE_URL::" },
      { name = "CENSUS_API_KEY", valueFrom = "${data.aws_secretsmanager_secret.app.arn}:CENSUS_API_KEY::" }
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "db-migrate"
      }
    }
  }])
}

output "db_migrate_command" {
  description = "Run this command once after first deploy to set up the database"
  value       = <<-EOT
    aws ecs run-task \
      --cluster ${aws_ecs_cluster.main.name} \
      --task-definition ${aws_ecs_task_definition.db_migrate.family} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${aws_subnet.public_a.id}],securityGroups=[${aws_security_group.ecs.id}],assignPublicIp=ENABLED}" \
      --region ${var.aws_region}
  EOT
}
