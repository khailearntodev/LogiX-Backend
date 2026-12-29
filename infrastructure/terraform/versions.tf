terraform {
  required_version = ">= 1.6.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }

  # Optional remote backend for team/CI usage (uncomment after creating Storage Account):
  # backend "azurerm" {
  #   resource_group_name  = "rg-logix-tfstate"
  #   storage_account_name = "stlogixtfstate"
  #   container_name       = "tfstate"
  #   key                  = "logix-aks.terraform.tfstate"
  # }
}

provider "azurerm" {
  features {
    resource_group {
      prevent_deletion_if_contains_resources = false
    }
  }
}
