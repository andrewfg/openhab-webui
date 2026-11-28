import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

vi.mock('@/api', () => ({
  getThingById: vi.fn(),
  getThingTypeById: vi.fn(),
  getChannelTypes: vi.fn(),
  getAvailableActionsForThing: vi.fn(),
  getConfigDescriptionByUri: vi.fn(),
  getAvailableFirmwaresForThing: vi.fn(),
  getThingConfigStatus: vi.fn(),
  updateThing: vi.fn(),
  updateThingConfig: vi.fn(),
  getAddonById: vi.fn()
}))

vi.mock('../dialog-promises', () => ({
  showToast: vi.fn()
}))

import * as api from '@/api'
import { useThingEditStore } from './useThingEditStore'

function thing(param: string) {
  return {
    UID: 'binding:type:id',
    thingTypeUID: 'binding:type',
    editable: true,
    label: 'Thing',
    configuration: { host: '192.0.2.1' },
    channels: [
      {
        uid: 'binding:type:id:channel',
        id: 'channel',
        configuration: { param }
      }
    ]
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('useThingEditStore channel configuration', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('sends the edited channel configuration in the thing update', async () => {
    const store = useThingEditStore()
    store.thing = thing('old') as any
    await nextTick()

    expect(store.applyChannelConfiguration('binding:type:id:channel', 'channel', { param: 'new' })).toBe(true)
    expect(store.thing?.channels?.[0].configuration).toEqual({ param: 'new' })

    const update = deferred<ReturnType<typeof thing>>()
    vi.mocked(api.updateThing).mockReturnValue(update.promise as any)

    store.save(true)

    expect(api.updateThing).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.updateThing).mock.calls[0][0].thing.channels?.[0].configuration).toEqual({ param: 'new' })
    expect(api.updateThingConfig).not.toHaveBeenCalled()

    update.resolve(thing('old'))
    await vi.waitFor(() => {
      expect(store.consumeOwnSaveReload()).toBe(true)
    })
    expect(store.thing?.channels?.[0].configuration).toEqual({ param: 'new' })
    expect(store.consumeOwnSaveReload()).toBe(false)
    expect(store.thingDirty).toBe(false)
  })

  it('does not restore an older thing when a reload finishes during the save', async () => {
    const store = useThingEditStore()
    store.thing = thing('edited') as any

    const load = deferred<ReturnType<typeof thing> | undefined>()
    vi.mocked(api.getThingById).mockReturnValue(load.promise as any)
    const finished = vi.fn()
    store.load('binding:type:id', finished)

    const update = deferred<ReturnType<typeof thing>>()
    vi.mocked(api.updateThing).mockReturnValue(update.promise as any)
    store.save(true)

    load.resolve(thing('old'))
    await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(true))

    expect(store.thing?.channels?.[0].configuration).toEqual({ param: 'edited' })
    expect(api.getThingTypeById).not.toHaveBeenCalled()

    update.resolve(thing('edited'))
    await vi.waitFor(() => {
      expect(store.consumeOwnSaveReload()).toBe(true)
    })
    expect(store.thing?.channels?.[0].configuration).toEqual({ param: 'edited' })
  })

  it('matches a channel by id when the uid is missing', () => {
    const store = useThingEditStore()
    store.thing = thing('old') as any
    store.thing.channels![0].uid = undefined as any

    expect(store.applyChannelConfiguration(undefined, 'channel', { param: 'by-id' })).toBe(true)
    expect(store.thing.channels?.[0].configuration).toEqual({ param: 'by-id' })
    expect(store.applyChannelConfiguration('missing', 'missing', { param: 'nope' })).toBe(false)
  })
})
