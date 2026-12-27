resource "azurerm_resource_group" "logix" {
  name     = var.resource_group_name
  location = var.location
  tags     = var.tags
}

resource "azurerm_kubernetes_cluster" "logix" {
  name                = var.aks_cluster_name
  location            = azurerm_resource_group.logix.location
  resource_group_name = azurerm_resource_group.logix.name
  dns_prefix          = var.aks_cluster_name
  sku_tier            = "Free"

  default_node_pool {
    name       = "system"
    node_count = var.aks_node_count
    vm_size    = var.aks_node_vm_size
  }

  identity {
    type = "SystemAssigned"
  }

  tags = var.tags

  lifecycle {
    ignore_changes = [
      default_node_pool[0].node_count,
    ]
  }
}

resource "azurerm_postgresql_flexible_server" "logix" {
  name                          = var.postgres_server_name
  resource_group_name           = azurerm_resource_group.logix.name
  location                      = var.postgres_location != "" ? var.postgres_location : azurerm_resource_group.logix.location
  version                       = "17"
  administrator_login           = var.postgres_admin_username
  administrator_password        = var.postgres_admin_password
  sku_name                      = var.postgres_sku_name
  storage_mb                    = var.postgres_storage_mb
  public_network_access_enabled = true
  tags                          = var.tags

  lifecycle {
    ignore_changes = [
      zone,
      high_availability,
    ]
  }
}

resource "azurerm_postgresql_flexible_server_configuration" "max_connections" {
  name      = "max_connections"
  server_id = azurerm_postgresql_flexible_server.logix.id
  value     = var.postgres_max_connections
}

# Allows Azure-hosted services (including AKS nodes) to reach the PostgreSQL endpoint over TLS.
resource "azurerm_postgresql_flexible_server_firewall_rule" "allow_azure_services" {
  name             = "AllowAzureServices"
  server_id        = azurerm_postgresql_flexible_server.logix.id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"

  # Wait until max_connections update finishes to avoid racing the PostgreSQL restart.
  depends_on = [azurerm_postgresql_flexible_server_configuration.max_connections]
}
