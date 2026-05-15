variable "aws_region" {
  description = "AWS region to deploy into"
  type        = string
  default     = "us-east-1"
}

variable "census_api_key" {
  description = "Your Census Bureau API key (get one free at api.census.gov/data/key_signup.html)"
  type        = string
  sensitive   = true
}

variable "mcp_api_key" {
  description = "A secret string your team uses to connect to the MCP server. Make it long and random."
  type        = string
  sensitive   = true
}
