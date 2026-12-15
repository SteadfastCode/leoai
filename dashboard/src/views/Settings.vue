<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import { startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { updateEntity, createLeoRefreshCheckout, cancelLeoRefresh, extractChurchConfig, requestMinistryPlan, getModelStats } from '../lib/api'
import EmbedSnippet from '../components/EmbedSnippet.vue'
import { user, isSuperAdmin, refreshUser } from '../lib/auth'
import { notify } from '../lib/notify'
import { settingsPayload } from '../lib/settingsPayload'
import { churchConfigForm, mergeExtractedChurchConfig } from '../lib/churchConfig'
import api from '../lib/api'

const props = defineProps(['domain', 'entity'])
const emit = defineEmits(['entity-updated'])
// Mirrors MAX_ENTRIES in backend/src/services/doNotRelay.js — the server caps on write.
const DO_NOT_RELAY_MAX_ENTRIES = 50

const form = ref({})
const saving = ref(false)
const modelStats = ref(null)
const modelStatsLoading = ref(false)
const snackbar = ref(false)
const snackbarMsg = ref('')
const leoRefreshLoading = ref(false)
const cancellingLeoRefresh = ref(false)
const extractingChurchConfig = ref(false)
const requestingMinistryPlan = ref(false)
const ministryPlanRequested = ref(props.entity?.ministryPlanRequested || false)
// LeoRefresh switched on by a superadmin rather than bought through Stripe
// (LEO-134). The backend holds these to the weekly windows whatever the stored
// frequency says, and there is no subscription to cancel.
const leoRefreshComped = computed(() => !!props.entity?.leoRefreshEnabled && !props.entity?.leoRefreshSubscriptionId)

watch(() => props.entity, (e) => {
  if (e) ministryPlanRequested.value = e.ministryPlanRequested || false
  if (e) form.value = {
    name: e.name,
    timezone: e.timezone,
    avgWaitTime: e.avgWaitTime,
    ownerPhone: e.ownerPhone,
    ownerEmail: e.ownerEmail,
    autoAddRepliesToKb: e.autoAddRepliesToKb,
    offerHandoffBeforeContact: e.offerHandoffBeforeContact ?? true,
    churchModeEnabled: e.churchModeEnabled,
    churchConfig: churchConfigForm(e),
    linksOpenInNewTab: e.linksOpenInNewTab ?? true,
    crawlSettings: {
      keepSocialHandles: e.crawlSettings?.keepSocialHandles  ?? false,
      keepShortUrls:     e.crawlSettings?.keepShortUrls      ?? false,
      variantPriceSweep: e.crawlSettings?.variantPriceSweep  ?? false,
      staleDays:         e.crawlSettings?.staleDays          ?? 0,
      // Superadmin-only on the server (LEO-124), like leoRefreshEnabled below:
      // posted by every user, dropped for an owner. Seeded from the entity so
      // an owner's save posts back the value that is already stored.
      honorRobots:       e.crawlSettings?.honorRobots        ?? false,
    },
    leoRefreshHour: e.leoRefreshHour ?? 3,
    // Weekly is the server default too (LEO-134) — a null here must not post
    // 'daily' back and quietly upgrade an entity to the heavier schedule.
    leoRefreshFrequency: e.leoRefreshFrequency ?? 'weekly',
    // Superadmin-only on the server: posted by every user, ignored for an owner.
    leoRefreshEnabled: e.leoRefreshEnabled ?? false,
    quotaWarningThresholds: e.quotaWarningThresholds ?? [50, 75, 90],
    quotaAlertChannels: e.quotaAlertChannels ?? ['email'],
    handoffFollowUp: {
      enabled:       e.handoffFollowUp?.enabled ?? true,
      intervalHours: e.handoffFollowUp?.intervalHours ?? 24,
    },
    weeklyDigest: {
      enabled:   e.weeklyDigest?.enabled   ?? false,
      dayOfWeek: e.weeklyDigest?.dayOfWeek ?? 1,
      hour:      e.weeklyDigest?.hour      ?? 13,
    },
    doNotRelay: [...(e.doNotRelay || [])],
    conversationRetentionDays: e.conversationRetentionDays ?? 0,
    ragThreshold: e.ragThreshold ?? 0.75,
  }
}, { immediate: true })

onMounted(() => {
  if (isSuperAdmin.value) fetchModelStats()
})

async function fetchModelStats() {
  modelStatsLoading.value = true
  try {
    const { data } = await getModelStats(props.domain, 30)
    modelStats.value = data
  } catch {
    // non-critical — silently ignore
  } finally {
    modelStatsLoading.value = false
  }
}

// Passkeys
const supportsPasskeys = browserSupportsWebAuthn()
const passkeyName = ref('')
const addingPasskey = ref(false)
const passkeyError = ref('')
const removingPasskey = ref('')
const editingPasskey = ref('')
const editingName = ref('')

function startRenamePasskey(pk) {
  editingPasskey.value = pk.credentialID
  editingName.value = pk.name
}

async function saveRenamePasskey(credentialID) {
  try {
    await api.patch(`/auth/passkey/${encodeURIComponent(credentialID)}`, { name: editingName.value })
    editingPasskey.value = ''
    await refreshUser()
  } catch (err) {
    passkeyError.value = err.response?.data?.error || 'Rename failed'
  }
}

async function addPasskey() {
  passkeyError.value = ''
  addingPasskey.value = true
  try {
    const { data: options } = await api.get('/auth/passkey/register-options')
    const registration = await startRegistration(options)
    await api.post('/auth/passkey/register-verify', { body: registration, passkeyName: passkeyName.value || 'Passkey' })
    passkeyName.value = ''
    await refreshUser()
  } catch (err) {
    passkeyError.value = err.response?.data?.error || err.message || 'Registration failed'
  } finally {
    addingPasskey.value = false
  }
}

async function removePasskey(credentialID) {
  removingPasskey.value = credentialID
  try {
    await api.delete(`/auth/passkey/${encodeURIComponent(credentialID)}`)
    await refreshUser()
  } catch (err) {
    passkeyError.value = err.response?.data?.error || 'Remove failed'
  } finally {
    removingPasskey.value = ''
  }
}

const FOLLOW_UP_INTERVAL_OPTIONS = [
  { value: 1,  title: '1 hour' },
  { value: 4,  title: '4 hours' },
  { value: 12, title: '12 hours' },
  { value: 24, title: '24 hours' },
  { value: 48, title: '48 hours' },
]

// 0=Sunday, matching Entity.weeklyDigest.dayOfWeek and JS getUTCDay().
const DAY_OF_WEEK_OPTIONS = [
  { value: 0, title: 'Sunday' },
  { value: 1, title: 'Monday' },
  { value: 2, title: 'Tuesday' },
  { value: 3, title: 'Wednesday' },
  { value: 4, title: 'Thursday' },
  { value: 5, title: 'Friday' },
  { value: 6, title: 'Saturday' },
]

const QUOTA_THRESHOLD_OPTIONS = [
  { value: 50, label: '50% (50 messages)' },
  { value: 75, label: '75% (75 messages)' },
  { value: 90, label: '90% (90 messages)' },
]

const hourOptions = Array.from({ length: 24 }, (_, h) => {
  const ampm = h < 12 ? 'AM' : 'PM'
  const display = h === 0 ? 12 : h > 12 ? h - 12 : h
  return { value: h, label: `${display}:00 ${ampm} UTC` }
})

const timezones = [
  'America/New_York', 'America/Chicago', 'America/Denver',
  'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu',
]

async function sendMinistryPlanRequest() {
  requestingMinistryPlan.value = true
  try {
    await requestMinistryPlan(props.domain)
    ministryPlanRequested.value = true
    snackbarMsg.value = 'Request sent! Steadfast Code will be in touch.'
    snackbar.value = true
  } catch (err) {
    snackbarMsg.value = err.response?.data?.error || 'Could not send request'
    snackbar.value = true
  } finally {
    requestingMinistryPlan.value = false
  }
}

async function populateChurchConfigFromKb() {
  extractingChurchConfig.value = true
  try {
    const { data } = await extractChurchConfig(props.domain)
    form.value.churchConfig = mergeExtractedChurchConfig(form.value.churchConfig, data)
    snackbarMsg.value = 'Fields populated from knowledge base — review and save'
    snackbar.value = true
  } catch (err) {
    snackbarMsg.value = err.response?.data?.error || 'Could not extract from knowledge base'
    snackbar.value = true
  } finally {
    extractingChurchConfig.value = false
  }
}

async function enableLeoRefresh() {
  leoRefreshLoading.value = true
  try {
    const { data } = await createLeoRefreshCheckout(props.domain)
    window.location.href = data.url
  } catch (err) {
    snackbarMsg.value = err.response?.data?.error || 'Could not start checkout'
    snackbar.value = true
    leoRefreshLoading.value = false
  }
}

async function disableLeoRefresh() {
  cancellingLeoRefresh.value = true
  try {
    await cancelLeoRefresh(props.domain)
    snackbarMsg.value = 'LeoRefresh will cancel at the end of the billing period.'
    snackbar.value = true
  } catch (err) {
    snackbarMsg.value = err.response?.data?.error || 'Could not cancel LeoRefresh'
    snackbar.value = true
  } finally {
    cancellingLeoRefresh.value = false
  }
}

// Human labels for the fields the server can reject (LEO-062). Keyed by the
// field path the API reports, so a nested rejection reads as its own control.
const REJECTION_LABELS = {
  name: 'Entity Name',
  timezone: 'Timezone',
  avgWaitTime: 'Avg. Handoff Wait Time',
  ownerPhone: 'Owner Phone',
  ownerEmail: 'Owner Email',
  quotaWarningThresholds: 'Usage alert thresholds',
  quotaAlertChannels: 'Alert delivery',
  conversationRetentionDays: 'Delete conversations after (days)',
  leoRefreshHour: 'LeoRefresh hour',
  leoRefreshFrequency: 'LeoRefresh frequency',
  leoRefreshEnabled: 'LeoRefresh',
  ragThreshold: 'Context relevance threshold',
  'crawlSettings.staleDays': 'Re-embed unchanged pages after (days)',
  'handoffFollowUp.intervalHours': 'Follow-up reminder interval',
  'weeklyDigest.dayOfWeek': 'Weekly digest day',
  'weeklyDigest.hour': 'Weekly digest time',
}

async function save() {
  saving.value = true
  try {
    const { data } = await updateEntity(props.domain, settingsPayload(form.value))
    emit('entity-updated', data)
    snackbarMsg.value = 'Settings saved'
    snackbar.value = true
  } catch (err) {
    // A 400 from the settings validator names every field it refused, and
    // nothing was written — say which ones instead of a bare "Save failed".
    const rejected = err.response?.data?.rejected
    if (Array.isArray(rejected) && rejected.length) {
      notify('Nothing was saved — some settings are out of range')
      for (const r of rejected.slice(0, 4)) {
        notify(`${REJECTION_LABELS[r.field] || r.field} ${r.reason}`)
      }
      if (rejected.length > 4) notify(`…and ${rejected.length - 4} more`)
    } else {
      snackbarMsg.value = 'Save failed'
      snackbar.value = true
    }
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="pa-6">
    <div class="text-h5 font-weight-bold mb-6">Settings</div>

    <!-- Embed code — shown prominently at top -->
    <v-card rounded="lg" elevation="0" border class="mb-6">
      <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-2 d-flex align-center gap-2">
        <v-icon size="18" color="primary">mdi-code-tags</v-icon>
        Your Embed Code
      </v-card-title>
      <v-card-text class="pt-0">
        <EmbedSnippet :domain="domain" />
      </v-card-text>
    </v-card>

    <div class="settings-grid mb-6">
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">General</v-card-title>
        <v-card-text class="pt-4">
          <v-text-field v-model="form.name" label="Entity Name" variant="outlined" density="comfortable" class="mb-3" hide-details />
          <v-select v-model="form.timezone" :items="timezones" label="Timezone" variant="outlined" density="comfortable" class="mb-3" hide-details />
          <v-text-field v-model="form.avgWaitTime" label="Avg. Handoff Wait Time" variant="outlined" density="comfortable" hide-details placeholder="e.g. 24 hours" />
        </v-card-text>
      </v-card>

      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Handoff Notifications</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-3">
            When Leo can't help a visitor and offers to connect them with your team, we'll notify you here. Leave blank to skip that channel.
          </div>
          <v-text-field v-model="form.ownerPhone" label="Owner Phone (SMS)" variant="outlined" density="comfortable" class="mb-3" hide-details placeholder="+15551234567" />
          <v-text-field v-model="form.ownerEmail" label="Owner Email" variant="outlined" density="comfortable" class="mb-3" hide-details placeholder="you@yourbusiness.com" />
          <v-switch
            v-model="form.offerHandoffBeforeContact"
            label="Offer to forward questions before sharing contact info"
            color="primary"
            hide-details
            density="compact"
          />
          <div class="text-caption text-medium-emphasis mt-1 mb-4">
            When enabled (recommended), Leo asks visitors if they'd like their question sent directly to your team before giving out a phone number or email. Disable to have Leo share contact info immediately.
          </div>
          <v-switch
            v-model="form.autoAddRepliesToKb"
            label="Automatically add owner replies to knowledge base"
            color="primary"
            hide-details
            density="compact"
          />
          <div class="text-caption text-medium-emphasis mt-1">
            When enabled, every reply you send from the dashboard is immediately embedded into Leo's knowledge base. You can still override this per reply.
          </div>
          <v-switch
            v-model="form.linksOpenInNewTab"
            label="Leo opens links in new tabs"
            color="primary"
            hide-details
            density="compact"
            class="mt-4"
          />
          <div class="text-caption text-medium-emphasis mt-1">
            When enabled, any links Leo shares open in a new browser tab instead of navigating away from the current page.
          </div>
        </v-card-text>
      </v-card>

      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Usage Alerts</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-3">
            Get notified by SMS and email before Leo hits the free plan limit (100 messages/month). Uncheck any you don't want.
          </div>
          <v-checkbox
            v-for="opt in QUOTA_THRESHOLD_OPTIONS"
            :key="opt.value"
            v-model="form.quotaWarningThresholds"
            :value="opt.value"
            :label="opt.label"
            color="primary"
            hide-details
            density="compact"
            class="mb-1"
          />
          <div class="text-body-2 text-medium-emphasis mt-5 mb-2">Alert delivery</div>
          <v-checkbox
            v-model="form.quotaAlertChannels"
            value="email"
            label="Email"
            color="primary"
            hide-details
            density="compact"
            class="mb-1"
          />
          <v-checkbox
            v-model="form.quotaAlertChannels"
            value="sms"
            label="SMS"
            color="primary"
            hide-details
            density="compact"
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis mt-3">
            Only applies to the free plan. Uses the phone and email configured in Handoff Notifications above. Uncheck both to disable usage alerts entirely.
          </div>
        </v-card-text>
      </v-card>

      <!-- ── Handoff Follow-Up ── -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Handoff Follow-Up Reminders</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-3">
            If a visitor is still waiting and you haven't replied, Leo will send you a reminder on the schedule below.
          </div>
          <v-switch
            v-model="form.handoffFollowUp.enabled"
            label="Send follow-up reminders"
            color="primary"
            hide-details
            density="compact"
            class="mb-3"
          />
          <v-select
            v-model="form.handoffFollowUp.intervalHours"
            :items="FOLLOW_UP_INTERVAL_OPTIONS"
            item-title="title"
            item-value="value"
            label="Reminder interval"
            variant="outlined"
            density="compact"
            hide-details
            :disabled="!form.handoffFollowUp.enabled"
            style="max-width: 180px"
          />
          <div class="text-caption text-medium-emphasis mt-2">
            Uses the same phone and email as Handoff Notifications above. Reminders repeat at this interval until you reply.
          </div>
        </v-card-text>
      </v-card>

      <!-- ── Weekly Digest ── -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Weekly Digest</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-3">
            A short email once a week: how many visitors Leo helped, what they asked most, what he
            couldn't answer, and anything still waiting on you.
          </div>
          <v-switch
            v-model="form.weeklyDigest.enabled"
            label="Send me a weekly digest"
            color="primary"
            hide-details
            density="compact"
            class="mb-3"
          />
          <div class="d-flex gap-3 align-center flex-wrap">
            <v-select
              v-model="form.weeklyDigest.dayOfWeek"
              :items="DAY_OF_WEEK_OPTIONS"
              item-title="title"
              item-value="value"
              label="Day"
              variant="outlined"
              density="compact"
              hide-details
              :disabled="!form.weeklyDigest.enabled"
              style="max-width: 160px"
            />
            <v-select
              v-model="form.weeklyDigest.hour"
              :items="hourOptions"
              item-title="label"
              item-value="value"
              label="Time (UTC)"
              variant="outlined"
              density="compact"
              hide-details
              :disabled="!form.weeklyDigest.enabled"
              style="max-width: 180px"
            />
          </div>
          <div class="text-caption text-medium-emphasis mt-3">
            Goes to the Owner Email above. Off by default. A week with no visitor activity sends
            nothing at all — Leo only writes when he has something to report.
            <template v-if="entity?.lastWeeklyDigestAt">
              Last sent: {{ new Date(entity.lastWeeklyDigestAt).toLocaleString() }}.
            </template>
          </div>
        </v-card-text>
      </v-card>

      <!-- ── Don't relay ── -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Don't Relay</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-3">
            Question types you'll never answer. Leo won't forward these — he'll decline warmly and
            offer what he can help with instead. Type a topic and press Enter.
          </div>
          <v-combobox
            v-model="form.doNotRelay"
            label="Topics Leo should not forward"
            placeholder="e.g. salary questions"
            variant="outlined"
            density="compact"
            chips
            closable-chips
            multiple
            clearable
            hide-details
          />
          <div class="text-caption text-medium-emphasis mt-3">
            Matched on the words you type, so keep entries short and plain — "competitor" catches more
            than "how do you compare to other bakeries". Up to {{ DO_NOT_RELAY_MAX_ENTRIES }} topics.
          </div>
        </v-card-text>
      </v-card>

      <!-- ── Crawl Settings ── -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Crawl Settings</v-card-title>
        <v-card-text class="pt-2">
          <div class="text-body-2 text-medium-emphasis mb-4">
            Fine-tune what gets kept during a crawl. Changes take effect on the next full scrape or rescrape.
          </div>
          <v-switch
            v-model="form.crawlSettings.keepSocialHandles"
            label="Keep short social handles (@mentions)"
            density="compact"
            hide-details
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis mb-4 ml-11">
            Keeps lines like "@FirstBaptist" that would otherwise be dropped by the 20-character minimum.
            Useful if your social handle appears standalone on the page.
          </div>
          <v-switch
            v-model="form.crawlSettings.keepShortUrls"
            label="Keep short standalone URLs"
            density="compact"
            hide-details
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis ml-11">
            Keeps bare URL strings (e.g. "https://shop.example.com") that appear as their own line.
            Off by default — most URLs appear in context and are already captured.
          </div>
          <v-divider class="my-4" />
          <v-switch
            v-model="form.crawlSettings.variantPriceSweep"
            label="Variant price sweep (shop sites)"
            density="compact"
            hide-details
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis ml-11">
            On pages with a price range or no single price, iterates product option dropdowns
            and captures the live price for each variant (e.g. Small: $3.25, Large: $4.50).
            Adds ~1–2s per product page. Recommended for sites with a shop subdomain.
          </div>
          <v-divider class="my-4" />
          <v-text-field
            v-model.number="form.crawlSettings.staleDays"
            label="Re-embed pages older than (days)"
            type="number"
            min="0"
            density="compact"
            variant="outlined"
            hide-details
            style="max-width: 240px"
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis">
            A rescrape normally skips any page whose content hash is unchanged. Set a number of
            days to also re-embed pages that simply haven't been scraped in a while — useful after
            a chunking or embedding change. <strong>0 disables it</strong> (the default).
          </div>

          <!-- robots.txt enforcement (LEO-071, reachable since LEO-124).
               Superadmin-only on the server too — an owner's copy of this key is
               dropped from the PATCH, so the switch simply is not rendered for
               them rather than saving nothing visibly. -->
          <template v-if="isSuperAdmin">
            <v-divider class="my-4" />
            <v-switch
              v-model="form.crawlSettings.honorRobots"
              density="compact"
              hide-details
              class="mb-1"
            >
              <template #label>
                <span class="d-flex align-center gap-2">
                  Honour robots.txt (skip disallowed pages)
                  <v-chip size="x-small" variant="tonal" color="warning">Superadmin</v-chip>
                </span>
              </template>
            </v-switch>
            <div class="text-caption text-medium-emphasis ml-11">
              Off by default. Every crawl already <em>records</em> what robots.txt would have
              excluded — read that list on the Knowledge Base page before switching this on.
              <strong>Careful:</strong> a site whose robots.txt disallows its own home path will
              crawl nothing, and a force scrape clears the knowledge base before it starts.
            </div>
          </template>
        </v-card-text>
      </v-card>

      <!-- ── Privacy & Retention ── -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Privacy &amp; Retention</v-card-title>
        <v-card-text class="pt-2">
          <div class="text-body-2 text-medium-emphasis mb-4">
            Visitors chat anonymously — a conversation is only ever keyed to a random session token.
            They can delete their own transcript at any time from the widget's ⋯ menu.
          </div>
          <v-text-field
            v-model.number="form.conversationRetentionDays"
            label="Delete conversations after (days of inactivity)"
            type="number"
            min="0"
            density="compact"
            variant="outlined"
            hide-details
            style="max-width: 320px"
            class="mb-1"
          />
          <div class="text-caption text-medium-emphasis">
            A daily sweep deletes visitor conversations that haven't been active for this many days.
            Counted from the last message, so an ongoing conversation is never cut short.
            <strong>0 keeps them forever</strong> (the default). Deletion is permanent — the
            transcript leaves your Conversations list too.
          </div>
        </v-card-text>
      </v-card>

      <v-card v-if="supportsPasskeys" rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Security — Passkeys</v-card-title>
        <v-card-text class="pt-4">
          <div class="text-body-2 text-medium-emphasis mb-4">
            Passkeys let you sign in with Face ID, Touch ID, or your device PIN — no password needed.
          </div>

          <v-alert v-if="passkeyError" type="error" variant="tonal" density="compact" class="mb-3" closable @click:close="passkeyError = ''">
            {{ passkeyError }}
          </v-alert>

          <div v-if="user?.passkeys?.length" class="mb-4">
            <div
              v-for="pk in user.passkeys"
              :key="pk.credentialID"
              class="d-flex align-center gap-3 py-2"
              style="border-bottom: 1px solid rgba(0,0,0,0.06)"
            >
              <v-icon size="20" color="primary">mdi-fingerprint</v-icon>
              <template v-if="editingPasskey === pk.credentialID">
                <v-text-field
                  v-model="editingName"
                  density="compact"
                  variant="outlined"
                  hide-details
                  autofocus
                  class="flex-grow-1"
                  @keyup.enter="saveRenamePasskey(pk.credentialID)"
                  @keyup.escape="editingPasskey = ''"
                />
                <v-btn size="small" variant="text" color="primary" @click="saveRenamePasskey(pk.credentialID)">Save</v-btn>
                <v-btn size="small" variant="text" @click="editingPasskey = ''">Cancel</v-btn>
              </template>
              <template v-else>
                <span class="text-body-2 flex-grow-1">{{ pk.name }}</span>
                <v-btn size="small" variant="text" icon @click="startRenamePasskey(pk)">
                  <v-icon size="16">mdi-pencil</v-icon>
                </v-btn>
                <v-btn size="small" variant="text" color="error" :loading="removingPasskey === pk.credentialID" @click="removePasskey(pk.credentialID)">
                  Remove
                </v-btn>
              </template>
            </div>
          </div>
          <div v-else class="text-body-2 text-medium-emphasis mb-4">No passkeys registered yet.</div>

          <div class="d-flex align-center gap-4">
            <v-text-field
              v-model="passkeyName"
              label="Passkey name (optional)"
              variant="outlined"
              density="compact"
              hide-details
              class="passkey-name-input"
              placeholder="e.g. MacBook Touch ID"
            />
            <v-btn
              color="primary"
              variant="tonal"
              prepend-icon="mdi-plus"
              :loading="addingPasskey"
              class="ml-auto flex-shrink-0"
              @click="addPasskey"
            >
              Add passkey
            </v-btn>
          </div>
        </v-card-text>
      </v-card>

      <v-card v-if="!isSuperAdmin && !entity?.churchModeEnabled" rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0 d-flex align-center gap-2">
          Church & Ministry Mode
          <v-chip size="x-small" variant="tonal" color="default">Available</v-chip>
        </v-card-title>
        <v-card-text class="pt-3">
          <div class="text-body-2 text-medium-emphasis mb-4">
            Leo can serve churches and ministries with theological depth — Scripture discussion, apologetics, church history, and more. Each church's doctrinal distinctives, mission, and statement of faith are configured to keep Leo on-message.
          </div>
          <div class="text-body-2 text-medium-emphasis mb-4">
            Church & Ministry Mode is reviewed and enabled by Steadfast Code. Submit a request and we'll be in touch.
          </div>
          <div v-if="ministryPlanRequested" class="d-flex align-center gap-2 text-body-2">
            <v-icon color="success" size="18">mdi-check-circle</v-icon>
            <span class="text-medium-emphasis">Request submitted — Steadfast Code will be in touch.</span>
          </div>
          <v-btn
            v-else
            variant="tonal"
            color="primary"
            prepend-icon="mdi-church"
            :loading="requestingMinistryPlan"
            @click="sendMinistryPlanRequest"
          >
            Request Ministry Plan
          </v-btn>
        </v-card-text>
      </v-card>

      <template v-if="isSuperAdmin">
        <v-card rounded="lg" elevation="0" border>
          <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0 d-flex align-center gap-2">
            RAG Tuning
            <v-chip size="x-small" variant="tonal" color="warning">Superadmin</v-chip>
          </v-card-title>
          <v-card-text class="pt-4">
            <div class="text-body-2 text-medium-emphasis mb-1">
              Context relevance threshold — chunks with a vector similarity score below this value are ignored. Higher = stricter matching, fewer context hits. Lower = more context, more noise.
            </div>
            <div class="d-flex align-center gap-3 mb-2">
              <v-slider
                v-model="form.ragThreshold"
                min="0.50"
                max="0.95"
                step="0.01"
                color="primary"
                track-color="grey-lighten-2"
                hide-details
                class="flex-grow-1"
              />
              <span class="text-body-2 font-weight-medium" style="min-width: 36px; text-align: right">{{ form.ragThreshold?.toFixed(2) }}</span>
            </div>
            <div class="text-caption text-medium-emphasis mb-5">Default: 0.75. Raise if Leo is answering with loosely related content; lower if he's missing questions you'd expect him to handle.</div>

            <!-- Stats -->
            <div class="text-body-2 font-weight-medium mb-2">Last 30 days</div>
            <div v-if="modelStatsLoading" class="text-body-2 text-medium-emphasis">Loading…</div>
            <div v-else-if="modelStats && modelStats.total > 0" class="model-stats-grid">
              <div class="stat-chip">
                <span class="stat-label">Total responses</span>
                <span class="stat-value">{{ modelStats.total }}</span>
              </div>
              <div class="stat-chip">
                <span class="stat-label">Haiku</span>
                <span class="stat-value">{{ modelStats.haiku }} <span class="text-medium-emphasis">({{ Math.round(modelStats.haiku / modelStats.total * 100) }}%)</span></span>
              </div>
              <div class="stat-chip">
                <span class="stat-label">Sonnet</span>
                <span class="stat-value">{{ modelStats.sonnet }} <span class="text-medium-emphasis">({{ Math.round(modelStats.sonnet / modelStats.total * 100) }}%)</span></span>
              </div>
              <div class="stat-chip">
                <span class="stat-label">Context hit rate</span>
                <span class="stat-value">{{ Math.round(modelStats.contextHits / modelStats.total * 100) }}%</span>
              </div>
              <div v-if="modelStats.avgTopScore != null" class="stat-chip">
                <span class="stat-label">Avg top score</span>
                <span class="stat-value">{{ modelStats.avgTopScore.toFixed(3) }}</span>
              </div>
            </div>
            <div v-else class="text-body-2 text-medium-emphasis">No annotated responses yet — stats will appear after the next conversation.</div>
          </v-card-text>
        </v-card>

        <v-card rounded="lg" elevation="0" border>
          <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-0">Church & Ministry Mode</v-card-title>
          <v-card-text class="pt-4">
            <v-switch v-model="form.churchModeEnabled" label="Enable Church & Ministry Mode" color="primary" hide-details class="mb-2" />
            <Transition name="church-expand">
              <div v-if="form.churchModeEnabled" class="church-config-fields">
                <v-btn
                  size="small"
                  variant="tonal"
                  prepend-icon="mdi-database-search"
                  :loading="extractingChurchConfig"
                  class="mb-4"
                  @click="populateChurchConfigFromKb"
                >
                  Populate from Knowledge Base
                </v-btn>
                <!-- Service times first: it is the most asked question a church
                     gets, and the only field here Leo answers from directly
                     whatever retrieval scored (LEO-133). -->
                <v-textarea
                  v-model="form.churchConfig.serviceTimes"
                  label="Service Times"
                  variant="outlined"
                  density="comfortable"
                  rows="2"
                  auto-grow
                  counter="1000"
                  class="mb-3"
                  placeholder="Sunday School 9:30 AM; Worship 10:45 AM (livestreamed, Children's Church ages 2 to 4th grade)"
                  persistent-hint
                  hint="One line per service, as you'd say it out loud. Leo answers service-time questions from this directly, so it never depends on finding them on your site. Leave it empty and Leo will keep saying it doesn't know rather than guess."
                />
                <v-textarea v-model="form.churchConfig.missionStatement" label="Mission Statement" variant="outlined" density="comfortable" rows="3" class="mb-3" hide-details />
                <v-textarea v-model="form.churchConfig.statementOfFaith" label="Statement of Faith" variant="outlined" density="comfortable" rows="4" class="mb-3" hide-details />
                <v-textarea v-model="form.churchConfig.denominationalDistinctives" label="Denominational Distinctives" variant="outlined" density="comfortable" rows="3" class="mb-3" hide-details />
                <v-textarea v-model="form.churchConfig.churchValues" label="Core Values" variant="outlined" density="comfortable" rows="3" class="mb-3" hide-details />
                <v-text-field v-model="form.churchConfig.pastoralToneNotes" label="Pastoral Tone" variant="outlined" density="comfortable" hide-details placeholder="e.g. warm and conversational" />
              </div>
            </Transition>
          </v-card-text>
        </v-card>
      </template>

      <!-- LeoRefresh — visible to all owners, payment-gated via Stripe -->
      <v-card rounded="lg" elevation="0" border>
        <v-card-title class="text-body-1 font-weight-semibold pa-4 pb-2 d-flex align-center gap-2">
          LeoRefresh
          <v-chip v-if="entity?.leoRefreshEnabled" size="x-small" color="success" variant="tonal" class="ml-1">
            {{ leoRefreshComped ? 'Active — comped' : 'Active' }}
          </v-chip>
          <v-chip v-else size="x-small" color="default" variant="tonal" class="ml-1">$10/mo add-on</v-chip>
          <!-- Superadmin comp switch (LEO-134). The Stripe webhook is the other
               way in; this one needs no subscription and an owner never sees it.
               Saved with the rest of the form by Save Changes. -->
          <v-switch
            v-if="isSuperAdmin"
            v-model="form.leoRefreshEnabled"
            :label="form.leoRefreshEnabled ? 'On' : 'Off'"
            color="primary"
            density="compact"
            inset
            hide-details
            class="ml-auto flex-grow-0"
          />
        </v-card-title>
        <v-card-text class="pt-0">
          <div class="text-body-2 text-medium-emphasis mb-4">
            Leo automatically rescrapes your site and re-embeds any changed pages on a schedule you control.
            Recommended for businesses with frequently updated content — menus, events, hours, product listings.
          </div>

          <!-- Not subscribed -->
          <template v-if="!entity?.leoRefreshEnabled">
            <v-alert type="info" variant="tonal" density="compact" class="mb-4">
              <strong>$10/month</strong>, billed separately. Cancel anytime from the billing portal.
            </v-alert>
            <v-btn
              color="primary"
              variant="tonal"
              prepend-icon="mdi-refresh-auto"
              :loading="leoRefreshLoading"
              @click="enableLeoRefresh"
            >
              Enable LeoRefresh
            </v-btn>
          </template>

          <!-- Subscribed — show advanced options -->
          <template v-else>
            <div class="text-body-2 font-weight-medium mb-3">Schedule</div>
            <div class="d-flex gap-3 align-center mb-4 flex-wrap">
              <v-select
                v-model="form.leoRefreshFrequency"
                :items="[{ title: 'Daily', value: 'daily' }, { title: 'Weekly', value: 'weekly' }]"
                item-title="title"
                item-value="value"
                label="Frequency"
                variant="outlined"
                density="compact"
                hide-details
                style="max-width: 140px"
              />
              <v-select
                v-model="form.leoRefreshHour"
                :items="hourOptions"
                item-title="label"
                item-value="value"
                label="Time (UTC)"
                variant="outlined"
                density="compact"
                hide-details
                style="max-width: 180px"
              />
            </div>
            <v-alert v-if="leoRefreshComped" type="info" variant="tonal" density="compact" class="mb-4">
              Held to <strong>weekly</strong> until there is a LeoRefresh subscription. Daily is saved as a
              preference and takes effect once the add-on is active.
            </v-alert>
            <div class="text-caption text-medium-emphasis mb-4">
              Times are in UTC.
              <template v-if="entity?.leoRefreshLastRun">
                Last run: {{ new Date(entity.leoRefreshLastRun).toLocaleString() }}.
              </template>
              <template v-else>
                Not yet run.
              </template>
            </div>
            <!-- The cancel endpoint needs a Stripe subscription; a comped entity
                 has none, and the switch above is how it goes off again. -->
            <v-btn
              v-if="!leoRefreshComped"
              size="small"
              variant="text"
              color="error"
              :loading="cancellingLeoRefresh"
              @click="disableLeoRefresh"
            >
              Cancel LeoRefresh
            </v-btn>
            <div v-else class="text-caption text-medium-emphasis">
              Switched on by Steadfast Code — there is no subscription to cancel.
            </div>
          </template>
        </v-card-text>
      </v-card>
    </div>

    <v-btn color="primary" :loading="saving" @click="save">Save Changes</v-btn>

    <v-snackbar v-model="snackbar" timeout="3000">{{ snackbarMsg }}</v-snackbar>
  </div>
</template>

<style scoped>
.settings-grid {
  columns: 4 420px;
  column-gap: 16px;
}

.settings-grid > * {
  break-inside: avoid;
  width: 100%;
  margin-bottom: 16px;
}

.passkey-name-input {
  min-width: 200px;
  flex: 1;
}

.model-stats-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.stat-chip {
  display: flex;
  flex-direction: column;
  background: rgba(0,0,0,0.04);
  border-radius: 8px;
  padding: 8px 12px;
  min-width: 100px;
}

.stat-label {
  font-size: 11px;
  color: rgba(0,0,0,0.5);
  margin-bottom: 2px;
}

.stat-value {
  font-size: 14px;
  font-weight: 600;
}

/* Church config expand/collapse animation */
.church-config-fields {
  overflow: hidden;
  padding-top: 8px;
}

.church-expand-enter-active,
.church-expand-leave-active {
  transition: max-height 0.35s ease, opacity 0.25s ease;
  max-height: 900px;
  overflow: hidden;
}

.church-expand-enter-from,
.church-expand-leave-to {
  max-height: 0;
  opacity: 0;
}
</style>
