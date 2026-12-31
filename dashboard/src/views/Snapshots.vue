<script setup>
// Scrape snapshots (LEO-186) — superadmin only.
//
// Every crawl archives the chunks it is about to replace (ScrapeSnapshot +
// ArchivedChunk, written by services/scrapePersist.js), and POST
// /scrape/snapshots/:id/restore puts them back. Until this view existed the
// endpoints were reachable only by curl or the MCP server, which meant the one
// rollback for a crawl that wrecked a knowledge base could not be used without
// first knowing a snapshot's id — and there was no way to learn one.
//
// So this is READ-FIRST: see that a domain has ten snapshots, when they were
// taken and what a given one holds, and only then decide. Restoring ONE page is
// the common case (a single page re-rendered to junk); restoring the whole
// snapshot rolls back every URL the crawl touched, so both go through the same
// confirm-by-domain dialog that AdminEntities.vue uses for the hard delete.
import { ref, computed, watch, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { getSnapshots, getSnapshotChunks, restoreSnapshot } from '../lib/api'
import { notify } from '../lib/notify'
import { makeDebug } from '../lib/debug'

// A restore is consequential, asynchronous and all but impossible to reproduce
// after the fact, so it narrates itself. Every light-tier line names what moved
// and where it came from, not just the new value.
const debug = makeDebug('Snapshots')

const props = defineProps({
  entitiesList: { type: Array, default: () => [] },
})

const route  = useRoute()
const router = useRouter()

const domain    = ref(route.query.domain || '')
const snapshots = ref([])
const loading   = ref(false)

// "now" is snapshotted once per render so relative ages inside one paint agree
// with each other, and so a spec can freeze the clock around a mount.
const now = Date.now()

const MODE_LABELS = {
  full:     'Full crawl',
  force:    'Force rescrape',
  rescrape: 'Rescrape',
}

// mode is a plain String on the model, not an enum the UI can rely on — an
// unknown value is shown as itself rather than swallowed.
function modeLabel(mode) {
  return MODE_LABELS[mode] || mode || 'unknown'
}

function modeColor(mode) {
  if (mode === 'force') return 'warning'
  if (mode === 'full')  return 'primary'
  return 'default'
}

// Deciding between ten snapshots is a question about recency first ("the one
// from before this morning's crawl"), so the age leads and the exact stamp
// follows it.
function relativeAge(ts) {
  if (!ts) return 'unknown age'
  const then = new Date(ts).getTime()
  if (Number.isNaN(then)) return 'unknown age'
  const seconds = Math.round((now - then) / 1000)
  if (seconds < 0)  return 'just now'
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`
  const months = Math.round(days / 30)
  return `${months} month${months === 1 ? '' : 's'} ago`
}

function formatTs(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

function countLabel(n, one, many) {
  const value = Number(n ?? 0)
  return `${value.toLocaleString()} ${value === 1 ? one : many}`
}

function syncQuery() {
  router.replace({ query: { ...route.query, domain: domain.value || undefined } })
}

async function load() {
  if (!domain.value) {
    snapshots.value = []
    return
  }
  loading.value = true
  expanded.value = []
  try {
    const { data } = await getSnapshots(domain.value)
    snapshots.value = Array.isArray(data) ? data : []
    debug('light', `snapshot list loaded — source: ${domain.value}, ${snapshots.value.length} snapshots`)
    syncQuery()
  } finally {
    loading.value = false
  }
}

function onDomainChange(value) {
  domain.value = value || ''
  chunksById.value = {}
  syncQuery()
  if (value) load()
  else snapshots.value = []
}

onMounted(() => {
  if (domain.value) load()
})

// ── Per-URL chunk viewer ─────────────────────────────────────────────────────
// The list endpoint drops affectedUrls to stay cheap, so the URLs in a snapshot
// are only knowable from its archived chunks. Fetched lazily on first expand and
// cached per snapshot — same bet PageExplorer makes about MAX_PAGES=500, and the
// chunks come back without their embeddings.
const expanded      = ref([])
const chunksById    = ref({})
const chunksLoading = ref({})
const openUrls      = ref({})   // `${snapshotId}|${url}` -> true

watch(expanded, (ids) => {
  for (const id of ids) loadChunks(id)
})

async function loadChunks(id) {
  if (chunksById.value[id] || chunksLoading.value[id]) return
  chunksLoading.value = { ...chunksLoading.value, [id]: true }
  try {
    const { data } = await getSnapshotChunks(id)
    chunksById.value = { ...chunksById.value, [id]: Array.isArray(data) ? data : [] }
    debug('light', `archived chunks loaded — source: snapshot ${id}, ${(data || []).length} chunks`)
  } catch {
    // The interceptor has already surfaced the failure; an empty list here just
    // keeps the panel from spinning for ever.
    chunksById.value = { ...chunksById.value, [id]: [] }
  } finally {
    chunksLoading.value = { ...chunksLoading.value, [id]: false }
  }
}

/** Archived chunks of one snapshot grouped by the page they came from. */
function urlGroups(id) {
  const chunks = chunksById.value[id]
  if (!chunks) return []
  const byUrl = new Map()
  for (const chunk of chunks) {
    if (!byUrl.has(chunk.url)) byUrl.set(chunk.url, [])
    byUrl.get(chunk.url).push(chunk)
  }
  return [...byUrl.entries()]
    .map(([url, list]) => ({ url, chunks: list }))
    .sort((a, b) => a.url.localeCompare(b.url))
}

function urlKey(id, url) {
  return `${id}|${url}`
}

function toggleUrl(id, url) {
  const key = urlKey(id, url)
  openUrls.value = { ...openUrls.value, [key]: !openUrls.value[key] }
}

function formatChunkContent(content) {
  return String(content || '')
    .replace(/^\[H1\] (.+)$/gm, '# $1')
    .replace(/^\[H2\] (.+)$/gm, '## $1')
    .replace(/^\[H3\] (.+)$/gm, '### $1')
}

// ── Restore (confirm by domain) ──────────────────────────────────────────────
const restoreDialog  = ref(false)
const restoreTarget  = ref(null)   // { snapshot, url|null }
const restoreConfirm = ref('')
const restoring      = ref(false)

/**
 * Whether a typed confirmation unlocks the restore.
 *
 * Deliberately looser than AdminEntities.vue's byte-exact delete check: a domain
 * is case-insensitive and a copy-paste drags whitespace, and unlike a delete
 * this action is itself recoverable — the restore writes its own snapshot. It is
 * still an EXACT match; no prefix, no substring.
 */
function domainMatches(typed, target) {
  if (!target) return false
  return String(typed ?? '').trim().toLowerCase() === String(target).toLowerCase()
}

const confirmed = computed(() => domainMatches(restoreConfirm.value, restoreTarget.value?.snapshot?.domain))

const restoreScope = computed(() => {
  if (!restoreTarget.value) return ''
  return restoreTarget.value.url
    ? `the page ${restoreTarget.value.url}`
    : `every page in this snapshot (${countLabel(restoreTarget.value.snapshot.pageCount, 'page', 'pages')})`
})

function openRestore(snapshot, url = null) {
  restoreTarget.value  = { snapshot, url }
  restoreConfirm.value = ''
  restoreDialog.value  = true
  debug('normal', `restore dialog opened — source: snapshot ${snapshot._id}, scope: ${url || 'whole snapshot'}`)
}

async function confirmRestore() {
  // The button is disabled unconfirmed, but the guard lives here too: this is
  // the call that overwrites a live knowledge base, and a disabled attribute is
  // the wrong place for the only thing standing in front of it.
  if (!confirmed.value || restoring.value) {
    debug('normal', `restore NOT issued — source: confirm box reads "${restoreConfirm.value}", expected "${restoreTarget.value?.snapshot?.domain}"`)
    return
  }
  const { snapshot, url } = restoreTarget.value
  restoring.value = true
  try {
    const { data } = await restoreSnapshot(snapshot._id, url)
    debug('light', `restore issued — source: snapshot ${snapshot._id} (${modeLabel(snapshot.mode)}, ${formatTs(snapshot.createdAt)}), scope: ${url || 'whole snapshot'}, restored ${data?.restored ?? '?'} chunks across ${data?.urls ?? '?'} urls`)
    notify(
      `Restored ${countLabel(data?.restored, 'chunk', 'chunks')} across ${countLabel(data?.urls, 'page', 'pages')}. ` +
      `${countLabel(data?.pagesMarkedStale, 'page', 'pages')} marked stale so the next rescrape re-reads them.`,
      'success',
    )
    restoreDialog.value = false
  } finally {
    restoring.value = false
  }
}
</script>

<template>
  <v-container fluid class="pa-6">
    <div class="d-flex align-center justify-space-between mb-6">
      <h2 class="text-h6 font-weight-bold">Snapshots</h2>
      <v-btn
        variant="text"
        prepend-icon="mdi-refresh"
        :loading="loading"
        :disabled="!domain"
        @click="load"
      >Refresh</v-btn>
    </div>

    <p class="text-body-2 text-medium-emphasis mb-4" style="max-width: 760px">
      Every crawl archives the chunks it replaces. Restoring one page is the usual fix for a page
      that re-rendered to junk; restoring a whole snapshot rolls back every page the crawl touched.
      A restore also marks the affected pages stale, so the next rescrape re-reads them.
    </p>

    <!-- Domain picker -->
    <div class="mb-4" style="max-width: 340px">
      <v-autocomplete
        :model-value="domain"
        :items="props.entitiesList"
        item-title="name"
        item-value="domain"
        label="Entity"
        placeholder="Search entities…"
        variant="outlined"
        density="compact"
        hide-details
        clearable
        auto-select-first
        @update:model-value="onDomainChange"
      >
        <template #item="{ item, props: iProps }">
          <v-list-item v-bind="iProps">
            <template #subtitle>{{ item.raw.domain }}</template>
          </v-list-item>
        </template>
      </v-autocomplete>
    </div>

    <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-4" />

    <div v-if="!domain" class="text-center text-medium-emphasis pa-8 text-body-2">
      Pick an entity to see its snapshots.
    </div>

    <v-card v-else rounded="lg" elevation="0" border>
      <div v-if="!loading && !snapshots.length" class="text-center text-medium-emphasis pa-8 text-body-2">
        No snapshots for this entity yet — one is written the next time it is crawled.
      </div>

      <v-expansion-panels v-else v-model="expanded" multiple variant="accordion">
        <v-expansion-panel
          v-for="snapshot in snapshots"
          :key="snapshot._id"
          :value="snapshot._id"
          class="snapshot-panel"
        >
          <v-expansion-panel-title class="py-2">
            <div class="d-flex align-center flex-grow-1 flex-wrap" style="min-width: 0; gap: 10px">
              <v-chip :color="modeColor(snapshot.mode)" size="small" variant="tonal" label class="snapshot-mode">
                {{ modeLabel(snapshot.mode) }}
              </v-chip>
              <div style="min-width: 0">
                <div class="text-body-2 font-weight-medium snapshot-age">{{ relativeAge(snapshot.createdAt) }}</div>
                <div class="text-caption text-medium-emphasis snapshot-stamp">{{ formatTs(snapshot.createdAt) }}</div>
              </div>
              <v-spacer />
              <span class="text-caption text-medium-emphasis snapshot-counts">
                {{ countLabel(snapshot.chunkCount, 'chunk', 'chunks') }}
                ·
                {{ countLabel(snapshot.pageCount, 'page', 'pages') }}
              </span>
              <v-btn
                class="restore-all"
                size="small"
                variant="text"
                color="error"
                prepend-icon="mdi-backup-restore"
                title="Restore every page in this snapshot"
                @click.stop="openRestore(snapshot)"
              >Restore all</v-btn>
            </div>
          </v-expansion-panel-title>

          <v-expansion-panel-text>
            <v-progress-linear v-if="chunksLoading[snapshot._id]" indeterminate color="primary" class="my-2" />

            <div
              v-else-if="chunksById[snapshot._id] && !chunksById[snapshot._id].length"
              class="text-body-2 text-medium-emphasis py-2"
            >
              This snapshot's archived chunks are gone — nothing left to restore.
            </div>

            <div v-else-if="chunksById[snapshot._id]">
              <div
                v-for="group in urlGroups(snapshot._id)"
                :key="group.url"
                class="url-group"
              >
                <div class="url-row" @click="toggleUrl(snapshot._id, group.url)">
                  <v-icon size="16" color="medium-emphasis">
                    {{ openUrls[urlKey(snapshot._id, group.url)] ? 'mdi-chevron-down' : 'mdi-chevron-right' }}
                  </v-icon>
                  <span class="url-text">{{ group.url }}</span>
                  <v-chip size="x-small" variant="tonal" label>
                    {{ countLabel(group.chunks.length, 'chunk', 'chunks') }}
                  </v-chip>
                  <v-btn
                    class="restore-page"
                    size="x-small"
                    variant="text"
                    color="error"
                    title="Restore just this page"
                    @click.stop="openRestore(snapshot, group.url)"
                  >Restore page</v-btn>
                </div>

                <div v-if="openUrls[urlKey(snapshot._id, group.url)]" class="url-chunks">
                  <div v-for="(chunk, idx) in group.chunks" :key="chunk._id" class="archived-chunk">
                    <div class="text-caption text-medium-emphasis mb-1">
                      Chunk {{ (chunk.chunkIndex ?? idx) + 1 }}
                      <template v-if="chunk.label"> · {{ chunk.label }}</template>
                      · {{ (chunk.content || '').length.toLocaleString() }} chars
                    </div>
                    <pre class="chunk-text">{{ formatChunkContent(chunk.content) }}</pre>
                  </div>
                </div>
              </div>
            </div>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>
    </v-card>

    <!-- Restore confirmation — same shape as the entity delete dialog -->
    <v-dialog v-model="restoreDialog" max-width="500" :persistent="restoring">
      <v-card rounded="lg">
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-2">
          Restore from snapshot?
        </v-card-title>
        <v-card-text class="pb-2">
          <p class="text-body-2 mb-3">
            This replaces the live chunks for <strong class="restore-scope">{{ restoreScope }}</strong>
            with the copy archived by the
            <strong>{{ modeLabel(restoreTarget?.snapshot?.mode) }}</strong> of
            {{ formatTs(restoreTarget?.snapshot?.createdAt) }}.
          </p>
          <p class="text-body-2 mb-2 text-medium-emphasis">
            Type <code>{{ restoreTarget?.snapshot?.domain }}</code> to confirm:
          </p>
          <v-text-field
            v-model="restoreConfirm"
            class="restore-confirm-input"
            variant="outlined"
            density="compact"
            hide-details
            autofocus
            :placeholder="restoreTarget?.snapshot?.domain"
            @keyup.enter="confirmRestore"
          />
        </v-card-text>
        <v-card-actions class="pa-4 pt-2">
          <v-spacer />
          <v-btn variant="text" :disabled="restoring" @click="restoreDialog = false">Cancel</v-btn>
          <v-btn
            class="restore-confirm"
            color="error"
            variant="tonal"
            :loading="restoring"
            :disabled="!confirmed"
            @click="confirmRestore"
          >Restore</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<style scoped>
.url-group {
  border-bottom: 1px solid rgba(var(--v-border-color), 0.4);
}
.url-group:last-child { border-bottom: none; }

.url-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 4px;
  cursor: pointer;
  min-width: 0;
}
.url-row:hover { background: rgba(var(--v-theme-primary), 0.04); }

.url-text {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.url-chunks {
  padding: 4px 0 10px 24px;
}

.archived-chunk + .archived-chunk { margin-top: 10px; }

.chunk-text {
  font-family: monospace;
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  padding: 10px 12px;
  margin: 0;
  border-radius: 6px;
  background: rgba(var(--v-theme-surface-variant, 0, 0, 0), 0.04);
  color: rgba(var(--v-theme-on-surface), 0.82);
}
</style>

<style>
.v-theme--dark .chunk-text {
  background: rgba(255, 255, 255, 0.04);
  color: rgba(255, 255, 255, 0.84);
}
.v-theme--dark .url-row:hover { background: rgba(var(--v-theme-primary), 0.08); }
</style>
