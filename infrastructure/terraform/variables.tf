variable "resource_group_name" {
  description = "Azure Resource Group containing LogiX AKS and PostgreSQL."
  type        = string
  default     = "rg-logix-prod"
}

variable "location" {
  description = "Azure region for all resources."
  type        = string
  default     = "southeastasia"
}

variable "aks_cluster_name" {
  description = "Name of the AKS cluster."
  type        = string
  default     = "aks-logix"
}

variable "aks_node_vm_size" {
  description = "VM size for the default AKS node pool."
  type        = string
  default     = "Standard_B4ms"
}

variable "aks_node_count" {
  description = "Initial node count for the default AKS node pool."
  type        = number
  default     = 1
}

variable "postgres_server_name" {
  description = "Globally unique Azure PostgreSQL Flexible Server name."
  type        = string
  default     = "pg-logix-student"
}

variable "postgres_location" {
  description = "Optional Azure region override for PostgreSQL (defaults to var.location when empty)."
  type        = string
  default     = ""
}

variable "postgres_admin_username" {
  description = "Administrator username for Azure PostgreSQL."
  type        = string
  default     = "logixadmin"
}

variable "postgres_admin_password" {
  description = "Administrator password for Azure PostgreSQL (never commit in tfvars)."
  type        = string
  sensitive   = true
}

variable "postgres_sku_name" {
  description = "SKU for Azure PostgreSQL Flexible Server (B_Standard_B1ms qualifies for Azure Student free tier)."
  type        = string
  default     = "B_Standard_B1ms"
}

variable "postgres_storage_mb" {
  description = "Storage size in MB for Azure PostgreSQL."
  type        = number
  default     = 32768
}

variable "postgres_max_connections" {
  description = "PostgreSQL max_connections parameter (100 gives headroom for all 11 services + HPA)."
  type        = string
  default     = "100"
}

variable "tags" {
  description = "Common tags applied to Azure resources."
  type        = map(string)
  default = {
    project     = "logix"
    environment = "aks"
    managed_by  = "terraform"
  }
}
