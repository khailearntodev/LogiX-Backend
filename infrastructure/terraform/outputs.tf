output "resource_group_name" {
  description = "Azure Resource Group name."
  value       = azurerm_resource_group.logix.name
}

output "aks_cluster_name" {
  description = "AKS cluster name."
  value       = azurerm_kubernetes_cluster.logix.name
}

output "postgres_server_name" {
  description = "Azure PostgreSQL Flexible Server name."
  value       = azurerm_postgresql_flexible_server.logix.name
}

output "postgres_fqdn" {
  description = "Fully qualified domain name of Azure PostgreSQL Flexible Server."
  value       = azurerm_postgresql_flexible_server.logix.fqdn
}

output "get_credentials_command" {
  description = "Command to configure kubectl for the created AKS cluster."
  value       = "az aks get-credentials --resource-group ${azurerm_resource_group.logix.name} --name ${azurerm_kubernetes_cluster.logix.name} --overwrite-existing"
}
