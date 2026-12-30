import base from './common.json'
import workbench from './common-workbench.json'
import localModels from './common-local-models.json'

// All files belong to the existing common namespace; public translation keys stay stable.
// Local model copy lives in its own file and extends `providerSettings.localModels`.
export default {
  ...base,
  ...workbench,
  providerSettings: { ...base.providerSettings, localModels: localModels.localModels },
}
