targetScope = 'resourceGroup'

@minLength(2)
@maxLength(48)
param functionAppName string

@minLength(3)
@maxLength(24)
param storageAccountName string

@minLength(3)
@maxLength(24)
param keyVaultName string

param appInsightsName string
param planName string
param location string = resourceGroup().location
param githubAppId string
param aiBaseUrl string = 'https://generativelanguage.googleapis.com/v1beta/openai'
param model string = 'gemini-2.0-flash'
param fallbackModel string = ''
param fallbackBaseUrl string = ''
param fallbackApiKeySecretName string = ''
param disabled bool = false
param dryRun bool = false
param maxWebhookBodyBytes int = 1000000
param maxDiffChars int = 60000
param installationDailyReviewCap int = 100
param repositoryDailyReviewCap int = 30
param pullRequestCooldownMinutes int = 15
param allowedInstallationIds string = ''
param deniedInstallationIds string = ''
param storageQueueDataContributorRoleId string = '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
param storageTableDataContributorRoleId string = '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
param storageBlobDataOwnerRoleId string = 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
param keyVaultSecretsUserRoleId string = '4633458b-17de-408a-b874-0445c86b69e6'
param monthlyBudgetAmount int = 0
param monthlyBudgetName string = ''
param budgetContactEmails array = []
param budgetStartDate string = utcNow('yyyy-MM-01T00:00:00Z')
param budgetEndDate string = '2099-12-31T23:59:59Z'

var queueServiceUri = 'https://${storageAccountName}.queue.core.windows.net'
var tableServiceUri = 'https://${storageAccountName}.table.core.windows.net'
var blobServiceUri = 'https://${storageAccountName}.blob.core.windows.net'
var keyVaultSecretReference = '@Microsoft.KeyVault(SecretUri=${keyVault.properties.vaultUri}secrets/'

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageAccountName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: planName
  location: location
  kind: 'linux'
  sku: {
    name: 'Y1'
    tier: 'Dynamic'
  }
  properties: {
    reserved: true
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: appInsightsName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    Request_Source: 'rest'
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
  }
}

resource functionApp 'Microsoft.Web/sites@2023-12-01' = {
  name: functionAppName
  location: location
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|20'
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: [
        {
          name: 'FUNCTIONS_EXTENSION_VERSION'
          value: '~4'
        }
        {
          name: 'FUNCTIONS_WORKER_RUNTIME'
          value: 'node'
        }
        {
          name: 'WEBSITE_RUN_FROM_PACKAGE'
          value: '1'
        }
        {
          name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
          value: appInsights.properties.ConnectionString
        }
        {
          name: 'AzureWebJobsStorage__accountName'
          value: storage.name
        }
        {
          name: 'AzureWebJobsStorage__credential'
          value: 'managedidentity'
        }
        {
          name: 'AzureWebJobsStorage__blobServiceUri'
          value: blobServiceUri
        }
        {
          name: 'AzureWebJobsStorage__queueServiceUri'
          value: queueServiceUri
        }
        {
          name: 'AzureWebJobsStorage__tableServiceUri'
          value: tableServiceUri
        }
        {
          name: 'AZURE_STORAGE_ACCOUNT_NAME'
          value: storage.name
        }
        {
          name: 'GITHUB_APP_ID'
          value: githubAppId
        }
        {
          name: 'GITHUB_WEBHOOK_SECRET'
          value: '${keyVaultSecretReference}GITHUB_WEBHOOK_SECRET/)'
        }
        {
          name: 'GITHUB_APP_PRIVATE_KEY'
          value: '${keyVaultSecretReference}GITHUB_APP_PRIVATE_KEY/)'
        }
        {
          name: 'AI_API_KEY'
          value: '${keyVaultSecretReference}AI_API_KEY/)'
        }
        {
          name: 'AI_BASE_URL'
          value: aiBaseUrl
        }
        {
          name: 'MODEL'
          value: model
        }
        {
          name: 'FALLBACK_MODEL'
          value: fallbackModel
        }
        {
          name: 'FALLBACK_BASE_URL'
          value: fallbackBaseUrl
        }
        {
          name: 'FALLBACK_API_KEY'
          value: empty(fallbackApiKeySecretName) ? '' : '${keyVaultSecretReference}${fallbackApiKeySecretName}/)'
        }
        {
          name: 'DISABLED'
          value: string(disabled)
        }
        {
          name: 'DRY_RUN'
          value: string(dryRun)
        }
        {
          name: 'MAX_WEBHOOK_BODY_BYTES'
          value: string(maxWebhookBodyBytes)
        }
        {
          name: 'MAX_DIFF_CHARS'
          value: string(maxDiffChars)
        }
        {
          name: 'INSTALLATION_DAILY_REVIEW_CAP'
          value: string(installationDailyReviewCap)
        }
        {
          name: 'REPOSITORY_DAILY_REVIEW_CAP'
          value: string(repositoryDailyReviewCap)
        }
        {
          name: 'PR_COOLDOWN_MINUTES'
          value: string(pullRequestCooldownMinutes)
        }
        {
          name: 'ALLOWED_INSTALLATION_IDS'
          value: allowedInstallationIds
        }
        {
          name: 'DENIED_INSTALLATION_IDS'
          value: deniedInstallationIds
        }
      ]
    }
  }
}

resource queueRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, functionApp.id, storageQueueDataContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageQueueDataContributorRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource tableRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, functionApp.id, storageTableDataContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageTableDataContributorRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource blobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, functionApp.id, storageBlobDataOwnerRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataOwnerRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource keyVaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, functionApp.id, keyVaultSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUserRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

module budget 'budget.bicep' = if (monthlyBudgetAmount > 0) {
  name: 'nitpick-monthly-budget'
  scope: subscription()
  params: {
    budgetName: empty(monthlyBudgetName) ? '${functionAppName}-monthly-budget' : monthlyBudgetName
    amount: monthlyBudgetAmount
    startDate: budgetStartDate
    endDate: budgetEndDate
    contactEmails: budgetContactEmails
  }
}

output functionAppUrl string = 'https://${functionApp.properties.defaultHostName}'
output functionAppPrincipalId string = functionApp.identity.principalId
