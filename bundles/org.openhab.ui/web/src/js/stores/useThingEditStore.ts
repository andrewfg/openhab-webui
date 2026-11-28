import { f7 } from 'framework7-vue'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import fastDeepEqual from 'fast-deep-equal/es6'
import cloneDeep from 'lodash/cloneDeep'

import * as api from '@/api'
import { ApiError, getErrorMessage } from '../hey-api'
import { showToast } from '../dialog-promises'

/**
 * The thing edit store is used by thing-details.vue to store data independent of the component's lifecycle.
 */
export const useThingEditStore = defineStore('thingEditStore', () => {
  // data
  const loading = ref(false)
  const configDirty = ref(false)
  const thingDirty = ref(false)

  const thing = ref<api.EnrichedThing | null>(null)
  const savedThing = ref<api.EnrichedThing | null>(null)
  const thingType = ref<api.ThingType | null>(null)
  const channelTypes = ref<api.ChannelType[] | null>(null)
  const configDescriptions = ref<api.EnrichedConfigDescription | null>(null)
  const thingActions = ref<api.ThingAction[] | null>(null)
  const configStatusInfo = ref<api.ConfigStatusMessage[] | null>(null)
  const firmwares = ref<api.Firmware[] | null>(null)
  const offerInstallBinding = ref<boolean | null>(null)
  const bindingHasErrors = ref<boolean | null>(null)

  // Bumps when a save starts or finishes, so a thing reload that was already in
  // flight cannot replace the channel configuration just written by Done.
  let revision = 0
  let savesInFlight = 0
  let ignoreOwnReload = false
  let ignoreOwnReloadTimer: ReturnType<typeof setTimeout> | undefined

  function beginSave(): number {
    savesInFlight += 1
    revision += 1
    return revision
  }

  function endSave(startedAt: number): boolean {
    savesInFlight = Math.max(0, savesInFlight - 1)
    if (startedAt !== revision) return false
    revision += 1
    return true
  }

  function isLoadCurrent(token: number): boolean {
    return token === revision && savesInFlight === 0
  }

  function armOwnSaveReload() {
    ignoreOwnReload = true
    if (ignoreOwnReloadTimer !== undefined) clearTimeout(ignoreOwnReloadTimer)
    ignoreOwnReloadTimer = setTimeout(() => {
      ignoreOwnReload = false
      ignoreOwnReloadTimer = undefined
    }, 2000)
  }

  function consumeOwnSaveReload(): boolean {
    if (!ignoreOwnReload) return false
    ignoreOwnReload = false
    if (ignoreOwnReloadTimer !== undefined) {
      clearTimeout(ignoreOwnReloadTimer)
      ignoreOwnReloadTimer = undefined
    }
    return true
  }

  function hasPendingSave(): boolean {
    return savesInFlight > 0
  }

  function applyChannelConfiguration(
    channelUid: string | undefined,
    channelId: string | undefined,
    configuration: Record<string, unknown> | undefined
  ): boolean {
    const current = thing.value
    if (!current?.channels) return false
    let idx = channelUid ? current.channels.findIndex((channel) => channel.uid === channelUid) : -1
    if (idx < 0 && channelId) idx = current.channels.findIndex((channel) => channel.id === channelId)
    if (idx < 0) return false
    const channels = current.channels.slice()
    channels[idx] = {
      ...channels[idx],
      configuration: { ...(configuration ?? {}) } as api.EnrichedChannel['configuration']
    }
    current.channels = channels
    return true
  }

  // watch
  watch(
    thing,
    () => {
      if (!loading.value) {
        // ignore changes during loading
        // create object clone to be able to delete the status part
        // which can change from eventsource but doesn't mean a thing modification
        let thingClone: Partial<api.EnrichedThing> | null = cloneDeep(thing.value)
        let savedThingClone: Partial<api.EnrichedThing> | null = cloneDeep(savedThing.value)
        if (!thingClone || !savedThingClone) return

        // check if the configuration has changed between the thing and the original/saved version
        configDirty.value = !fastDeepEqual(thingClone.configuration, savedThingClone.configuration)

        // check if the rest of the thing has changed between the thing and the original/saved version
        delete thingClone.statusInfo
        delete thingClone.configuration
        delete savedThingClone.statusInfo
        delete savedThingClone.configuration
        thingDirty.value = !fastDeepEqual(thingClone, savedThingClone)

        offerInstallBinding.value = false
        bindingHasErrors.value = false
        if (thing.value?.statusInfo?.statusDetail === 'HANDLER_MISSING_ERROR') {
          const bindingId = thing.value.UID.split(':')[0]
          if (bindingId) {
            void api.getAddonById({ addonId: 'binding-' + bindingId }).then((binding) => {
              offerInstallBinding.value = !binding || !binding.installed
              bindingHasErrors.value = !offerInstallBinding.value
            })
          }
        }
      }
    },
    { deep: true }
  )

  // computed
  const editable = computed(() => thing.value?.editable)
  const isExtensible = computed(() => (thingType?.value?.extensibleChannelTypeIds?.length ?? 0) > 0)
  const hasLinkedItems = computed(() => thing.value?.channels?.find((c) => c.linkedItems?.length))

  // methods
  function applyThingTypeConfigDescriptions(): boolean {
    if (thingType.value && thingType.value.configParameters && thingType.value.parameterGroups) {
      console.debug('No specific config description available for this thing, using config description from thing type instead.')
      configDescriptions.value = {
        parameterGroups: thingType.value.parameterGroups,
        parameters: thingType.value.configParameters
      }
      return true
    }
    return false
  }

  function load(thingUID: string, loadingFinishedCallback: (success: boolean) => void) {
    if (loading.value) return
    const loadToken = revision
    loading.value = true

    api
      .getThingById({ thingUID })
      .then((data) => {
        if (!isLoadCurrent(loadToken)) {
          loading.value = false
          loadingFinishedCallback(true)
          return
        }
        if (!data) {
          thing.value = null
          console.warn('Thing not found')
          loadingFinishedCallback(false)
          loading.value = false
          return
        }

        thing.value = data

        Promise.allSettled([
          api.getThingTypeById({ thingTypeUID: thing.value.thingTypeUID }),
          api.getChannelTypes({ prefixes: 'system,' + thing.value.thingTypeUID.split(':')[0] }),
          api.getAvailableActionsForThing({ thingUID }),
          api.getConfigDescriptionByUri({ uri: 'thing:' + thingUID }),
          api.getAvailableFirmwaresForThing({ thingUID }),
          api.getThingConfigStatus({ thingUID })
        ])
          .then(([thingTypeResult, channelTypesResult, actionsResult, configDescResult, firmwareResult, configStatusResult]) => {
            if (thingTypeResult.status === 'fulfilled') {
              thingType.value = thingTypeResult.value && Object.keys(thingTypeResult.value).length > 0 ? thingTypeResult.value : null
            } else {
              thingType.value = null
              const message = `Cannot load thing-type '${data.thingTypeUID}'`
              console.error(message, thingTypeResult.reason)
              f7.dialog.alert(message + ': ' + getErrorMessage(thingTypeResult.reason))
            }

            if (channelTypesResult.status === 'fulfilled') {
              channelTypes.value = channelTypesResult.value ?? []
            } else {
              channelTypes.value = null
              const message = `Cannot load channel-types for thing-type '${data.thingTypeUID}'`
              console.error(message, channelTypesResult.reason)
              f7.dialog.alert(message + ': ' + getErrorMessage(channelTypesResult.reason))
            }

            if (actionsResult.status === 'fulfilled') {
              if (!actionsResult.value || Array.isArray(actionsResult.value) === false) {
                thingActions.value = []
              } else {
                thingActions.value = actionsResult.value
                  .filter((a) => a.visibility === 'VISIBLE' || a.visibility === 'EXPERT')
                  .filter((a) => a.inputConfigDescriptions !== undefined)
                  .sort((a, b) => (a.label || '').localeCompare(b.label || ''))
              }
            } else {
              thingActions.value = []
              console.error(`Cannot load '${thingUID}' thing actions`, actionsResult.reason)
            }

            if (configDescResult.status === 'fulfilled') {
              if (configDescResult.value && Object.keys(configDescResult.value).length > 0) {
                configDescriptions.value = configDescResult.value
              } else {
                // no specific config description available for this thing, try to use the thing type config description
                if (!applyThingTypeConfigDescriptions()) {
                  console.debug(`No config description available for Thing '${thingUID}'`)
                }
              }
            } else {
              if (!applyThingTypeConfigDescriptions()) {
                configDescriptions.value = null
              }
              console.error(`Cannot load '${thingUID}' config descriptions`, configDescResult.reason)
            }

            if (firmwareResult.status === 'fulfilled') {
              firmwares.value = firmwareResult.value && Object.keys(firmwareResult.value).length > 0 ? firmwareResult.value : []
            } else {
              firmwares.value = null
              console.error(`Cannot load '${thingUID}' firmwares`, firmwareResult.reason)
            }

            if (configStatusResult.status === 'fulfilled') {
              configStatusInfo.value = configStatusResult.value ?? null
            } else {
              configStatusInfo.value = null
              console.error(`Cannot load '${thingUID}' config status`, configStatusResult.reason)
            }

            if (!isLoadCurrent(loadToken)) {
              loading.value = false
              loadingFinishedCallback(true)
              return
            }
            savedThing.value = cloneDeep(thing.value)
            loadingFinishedCallback(true)
            loading.value = false
          })
          .catch((err) => {
            console.error('Unexpected error in Promise.allSettled', err)
            loading.value = false
            loadingFinishedCallback(isLoadCurrent(loadToken) ? false : true)
          })
      })
      .catch((err) => {
        if (!isLoadCurrent(loadToken)) {
          loading.value = false
          loadingFinishedCallback(true)
          return
        }
        thing.value = null
        thingType.value = null
        channelTypes.value = null
        thingActions.value = []
        configDescriptions.value = null
        configStatusInfo.value = null
        firmwares.value = null
        let message = `Cannot load Thing '${thingUID}': ${err}`
        console.error(message)
        f7.dialog.alert(message)
        loadingFinishedCallback(false)
        loading.value = false
      })
  }

  function save(forceSaveThing: boolean = false) {
    if (!editable.value || !thing.value) return

    const startedAt = beginSave()
    const payload = cloneDeep(thing.value)
    const configOnly = configDirty.value && !thingDirty.value && !forceSaveThing
    let successMessage: string
    let promise: Promise<api.EnrichedThing | undefined>
    // if configDirty flag is set, assume the config has to be saved with PUT /rest/things/:thingId/config
    if (configOnly) {
      successMessage = 'Thing configuration updated'
      promise = api.updateThingConfig({ thingUID: payload.UID, body: payload.configuration })
    } else {
      successMessage = 'Thing updated'
      // otherwise (for example, channels or label) use the regular PUT /rest/thing/:thingId
      promise = api.updateThing({ thingUID: payload.UID, thing: payload })
    }

    promise
      .then(() => {
        if (endSave(startedAt)) {
          // Keep the edited thing. Do not copy the save response over it: a config-only
          // update returns the thing from before the handler applied the new configuration.
          savedThing.value = cloneDeep(thing.value)
          if (!configOnly) armOwnSaveReload()
        }
        if (configDirty.value && !thingDirty.value && !forceSaveThing) configDirty.value = false
        thingDirty.value = false
        if (configDirty.value) {
          // if still dirty, save again to save the configuration
          save()
        }
        void showToast(successMessage)
      })
      .catch((err: ApiError | Error) => {
        endSave(startedAt)
        if ('response' in err && err.response && (err.response.status === 409 || err.response.statusText === 'Conflict')) {
          void showToast('Cannot modify configuration of uninitialized Thing.')
        }
      })
  }

  return {
    configDirty,
    thingDirty,

    thing,
    thingType,
    channelTypes,
    configDescriptions,
    thingActions,
    configStatusInfo,
    firmwares,

    editable,
    isExtensible,
    hasLinkedItems,
    offerInstallBinding,
    bindingHasErrors,

    load,
    save,
    applyChannelConfiguration,
    hasPendingSave,
    consumeOwnSaveReload
  }
})
