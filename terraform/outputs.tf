output "mcp_url" {
  description = "The HTTPS URL your team adds to Claude Desktop"
  value       = "https://${aws_cloudfront_distribution.app.domain_name}/mcp"
}

output "ecr_repository_url" {
  description = "Where to push your Docker image"
  value       = aws_ecr_repository.app.repository_url
}
