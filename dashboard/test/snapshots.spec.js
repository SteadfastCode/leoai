// Snapshots view (views/Snapshots.vue) — LEO-186.
//
// The subject is the reading half of a rollback tool and the friction in front
// of the writing half: what a row tells a superadmin who is choosing between ten
// snapshots, and the confirm box that stands between a click and a call that
// overwrites a live knowledge base. Vuetify is stubbed (test/setup.js), so these
// assert bound props and rendered text, never Vuetify's own behaviour.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { notifications } from '../src/lib/notify'

const getSnapshots      = vi.fn()
const getSnapshotChunks = vi.fn()
const restoreSnapshot   = vi.fn()

vi.mock('../src/lib/api', () => ({
  getSnapshots:      (...a) => getSnapshots(...a),
  getSnapshotChunks: (...a) => getSnapshotChunks(...a),
  restoreSnapshot:   (...a) => restoreSnapshot(...a),
}))

const replace = vi.fn()
vi.mock('vue-router', () => ({
  useRoute:  () => ({ query: { domain: 'dosiedough.com' } }),
  useRouter: () => ({ replace }),
}))

const Snapshots = (await import('../src/views/Snapshots.vue')).default

// Frozen so the relative ages below are exact, not "about".
const NOW = new Date('2026-12-31T12:00:00.000Z')

const SNAPSHOTS = [
  {
    _id: 'snap-force',
    domain: 'dosiedough.com',
    mode: 'force',
    chunkCount: 19,
    pageCount: 7,
    createdAt: '2026-12-31T09:00:00.000Z',   // 3 hours ago
  },
  {
    _id: 'snap-rescrape',
    domain: 'dosiedough.com',
    mode: 'rescrape',
    chunkCount: 1,
    pageCount: 1,
    createdAt: '2026-12-29T12:00:00.000Z',   // 2 days ago
  },
]

const CHUNKS = [
  { _id: 'c1', url: 'https://dosiedough.com/menu',  chunkIndex: 0, content: '[H1] Menu\nSourdough' },
  { _id: 'c2', url: 'https://dosiedough.com/menu',  chunkIndex: 1, content: 'Rye, daily' },
  { _id: 'c3', url: 'https://dosiedough.com/about', chunkIndex: 0, content: '[H1] About us' },
]

async function mountView(snapshots = SNAPSHOTS) {
  getSnapshots.mockResolvedValue({ data: snapshots })
  const wrapper = mount(Snapshots, { props: { entitiesList: [{ name: 'Dosie Dough', domain: 'dosiedough.com' }] } })
  await nextTick()
  await nextTick()
  return wrapper
}

const panels       = (w) => w.findAll('v-expansion-panel-stub')
const restoreAll   = (w) => w.findAll('.restore-all')
const restorePage  = (w) => w.findAll('.restore-page')
const confirmBtn   = (w) => w.find('.restore-confirm')
const confirmInput = (w) => w.findComponent('.restore-confirm-input')

// A stubbed v-btn renders its bound props as attributes, so `:disabled` is
// present either way and the VALUE is what says which — an absent attribute
// would mean the binding vanished, which is itself a failure worth seeing.
const confirmDisabled = (w) => confirmBtn(w).attributes('disabled')

/** Type into the stubbed confirm field by driving its v-model directly. */
async function typeConfirm(wrapper, value) {
  confirmInput(wrapper).vm.$emit('update:modelValue', value)
  await nextTick()
}

/** Expand a snapshot panel the way v-expansion-panels would. */
async function expand(wrapper, id) {
  wrapper.findComponent('.snapshot-panel').vm // touch so a missing panel fails loudly
  wrapper.findAllComponents({ name: 'VExpansionPanels' })[0].vm.$emit('update:modelValue', [id])
  await nextTick()
  await nextTick()
  await nextTick()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  notifications.value = []
  getSnapshots.mockReset()
  getSnapshotChunks.mockReset().mockResolvedValue({ data: CHUNKS })
  restoreSnapshot.mockReset().mockResolvedValue({ data: { restored: 19, urls: 7, pagesMarkedStale: 7 } })
  replace.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the snapshot list', () => {
  it('asks for the snapshots of the domain in the route query', async () => {
    await mountView()
    expect(getSnapshots).toHaveBeenCalledWith('dosiedough.com')
  })

  it('renders one row per snapshot, newest first as the server ordered them', async () => {
    const wrapper = await mountView()
    expect(panels(wrapper)).toHaveLength(2)
    expect(wrapper.findAll('.snapshot-age').map((n) => n.text())).toEqual(['3 hours ago', '2 days ago'])
  })

  it('names the crawl mode in words rather than the stored value', async () => {
    const wrapper = await mountView()
    expect(wrapper.findAll('.snapshot-mode').map((n) => n.text())).toEqual(['Force rescrape', 'Rescrape'])
  })

  it('shows an unrecognised mode as itself instead of swallowing it', async () => {
    const wrapper = await mountView([{ ...SNAPSHOTS[0], mode: 'partial' }])
    expect(wrapper.find('.snapshot-mode').text()).toBe('partial')
  })

  it('shows the absolute stamp alongside the age, so two same-day crawls are separable', async () => {
    const wrapper = await mountView()
    const stamps = wrapper.findAll('.snapshot-stamp').map((n) => n.text())
    expect(stamps[0]).not.toBe('—')
    expect(stamps[0]).toContain('2026')
    expect(stamps[0]).not.toBe(stamps[1])
  })

  it('counts chunks and pages, singular when there is one of them', async () => {
    const wrapper = await mountView()
    const counts = wrapper.findAll('.snapshot-counts').map((n) => n.text().replace(/\s+/g, ' ').trim())
    expect(counts[0]).toBe('19 chunks · 7 pages')
    expect(counts[1]).toBe('1 chunk · 1 page')
  })

  it('treats a missing count as zero rather than printing undefined', async () => {
    const wrapper = await mountView([{ _id: 'x', domain: 'dosiedough.com', mode: 'full', createdAt: NOW.toISOString() }])
    expect(wrapper.find('.snapshot-counts').text().replace(/\s+/g, ' ').trim()).toBe('0 chunks · 0 pages')
  })

  it('says so when a domain has no snapshots at all', async () => {
    const wrapper = await mountView([])
    expect(panels(wrapper)).toHaveLength(0)
    expect(wrapper.text()).toMatch(/No snapshots for this entity yet/)
  })
})

describe('the per-URL chunk viewer', () => {
  it('fetches a snapshot\'s archived chunks on first expand, and groups them by page', async () => {
    const wrapper = await mountView()
    expect(getSnapshotChunks).not.toHaveBeenCalled()

    await expand(wrapper, 'snap-force')

    expect(getSnapshotChunks).toHaveBeenCalledWith('snap-force')
    // Three chunks over two pages — one row each, sorted by URL.
    expect(wrapper.findAll('.url-text').map((n) => n.text())).toEqual([
      'https://dosiedough.com/about',
      'https://dosiedough.com/menu',
    ])
  })

  it('offers a per-page restore beside every page in the snapshot', async () => {
    const wrapper = await mountView()
    await expand(wrapper, 'snap-force')
    expect(restorePage(wrapper)).toHaveLength(2)
  })
})

describe('the restore confirm dialog', () => {
  it('keeps the restore button disabled until the domain is typed', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[0].trigger('click')

    expect(confirmDisabled(wrapper)).toBe('true')

    await typeConfirm(wrapper, 'dosiedough.com')
    expect(confirmDisabled(wrapper)).toBe('false')
  })

  it('does NOT issue the restore while the box is unconfirmed, even if the button is reached', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[0].trigger('click')

    await confirmBtn(wrapper).trigger('click')
    expect(restoreSnapshot).not.toHaveBeenCalled()

    // A near miss is still a miss — no prefix, no substring.
    await typeConfirm(wrapper, 'dosiedough')
    await confirmBtn(wrapper).trigger('click')
    expect(restoreSnapshot).not.toHaveBeenCalled()

    await typeConfirm(wrapper, 'dosiedough.com.au')
    await confirmBtn(wrapper).trigger('click')
    expect(restoreSnapshot).not.toHaveBeenCalled()
  })

  it('accepts the domain trimmed and in any case', async () => {
    for (const typed of ['dosiedough.com', '  dosiedough.com  ', 'DosieDough.COM', '\tDOSIEDOUGH.com\n']) {
      restoreSnapshot.mockClear()
      const wrapper = await mountView()
      await restoreAll(wrapper)[0].trigger('click')
      await typeConfirm(wrapper, typed)
      await confirmBtn(wrapper).trigger('click')
      expect(restoreSnapshot, `typed ${JSON.stringify(typed)}`).toHaveBeenCalledTimes(1)
    }
  })

  it('restores the whole snapshot with no url when "Restore all" opened the dialog', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[1].trigger('click')
    await typeConfirm(wrapper, 'dosiedough.com')
    await confirmBtn(wrapper).trigger('click')

    expect(restoreSnapshot).toHaveBeenCalledWith('snap-rescrape', null)
  })

  it('restores a single page when a page row opened the dialog', async () => {
    const wrapper = await mountView()
    await expand(wrapper, 'snap-force')
    await restorePage(wrapper)[1].trigger('click')

    expect(wrapper.find('.restore-scope').text()).toBe('the page https://dosiedough.com/menu')

    await typeConfirm(wrapper, 'dosiedough.com')
    await confirmBtn(wrapper).trigger('click')

    expect(restoreSnapshot).toHaveBeenCalledWith('snap-force', 'https://dosiedough.com/menu')
  })

  it('names the whole-snapshot scope in pages, so "all" is not an abstraction', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[0].trigger('click')
    expect(wrapper.find('.restore-scope').text()).toBe('every page in this snapshot (7 pages)')
  })

  it('clears a previously typed confirmation when the dialog is reopened', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[0].trigger('click')
    await typeConfirm(wrapper, 'dosiedough.com')
    expect(confirmDisabled(wrapper)).toBe('false')

    await restoreAll(wrapper)[1].trigger('click')
    expect(confirmDisabled(wrapper)).toBe('true')
    await confirmBtn(wrapper).trigger('click')
    expect(restoreSnapshot).not.toHaveBeenCalled()
  })

  it('reports what the restore actually did, including the pages left stale', async () => {
    const wrapper = await mountView()
    await restoreAll(wrapper)[0].trigger('click')
    await typeConfirm(wrapper, 'dosiedough.com')
    await confirmBtn(wrapper).trigger('click')
    await nextTick()

    expect(notifications.value).toHaveLength(1)
    expect(notifications.value[0].color).toBe('success')
    expect(notifications.value[0].message).toContain('19 chunks')
    expect(notifications.value[0].message).toContain('7 pages')
    expect(notifications.value[0].message).toMatch(/stale/)
  })
})
