<template>
  <div v-if="visible" class="whats-new-overlay" @click.self="dismiss">
    <div class="whats-new-modal" role="dialog" aria-modal="true"
         aria-labelledby="whats-new-title" data-testid="whats-new-modal">
      <button type="button" class="whats-new-close"
              :aria-label="lang.whatsNewClose"
              data-testid="whats-new-close"
              @click="dismiss">
        <v-icon name="x"></v-icon>
      </button>

      <div class="modal-header">
        <span class="version-pill" aria-hidden="true">{{ lang.whatsNewBadge }}</span>
        <h2 id="whats-new-title">{{ lang.whatsNewArchiveTitle }}</h2>
      </div>

      <div class="modal-content">
        <p class="lede">{{ lang.whatsNewArchiveLede }}</p>

        <ul class="highlights">
          <li>
            <v-icon name="search" class="highlight-icon"></v-icon>
            <div>
              <p class="highlight-title">{{ lang.whatsNewArchiveFindTitle }}</p>
              <p class="highlight-detail">{{ lang.whatsNewArchiveFindDetail }}</p>
            </div>
          </li>
          <li>
            <v-icon name="monitor" class="highlight-icon"></v-icon>
            <div>
              <p class="highlight-title">{{ lang.archiveLocalOnly }}</p>
              <p class="highlight-detail">{{ lang.whatsNewArchiveLocalDetail }} {{ planNote }}</p>
            </div>
          </li>
          <li>
            <v-icon name="sliders" class="highlight-icon"></v-icon>
            <div>
              <p class="highlight-title">{{ lang.whatsNewArchiveControlTitle }}</p>
              <p class="highlight-detail">{{ lang.whatsNewArchiveControlDetail }}</p>
            </div>
          </li>
        </ul>

        <label class="switch-row">
          <span class="switch-title">{{ lang.archiveSwitch }}</span>
          <toggle-button
              data-testid="whats-new-toggle"
              v-model="enabled"
              :sync="true"
              :width="36"
              :height="20"
              :color="{checked: '#fa8072', unchecked: '#ccc'}"
          />
        </label>
        <p class="switch-note" data-testid="whats-new-note">{{ note }}</p>

        <div class="actions">
          <button type="button" class="primary-action" ref="dismissButton"
                  data-testid="whats-new-dismiss"
                  @click="dismiss">
            {{ lang.whatsNewDismiss }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
/**
 * Introduces auto-save to people who updated, and asks for it, once.
 *
 * Auto-save keeps a record of what was browsed, so on their Macs nothing is
 * recorded before they have seen this. The switch starts on; closing the
 * dialog any way keeps it as it stands, and recording starts then. A new
 * installation starts with auto-save on, as its setup guide says, and never
 * reports undecided.
 *
 * Whether they were asked lives in the app (`archive.undecided`), not in this
 * browser: Safari clears a site's storage, and the Safari menu needs to know
 * too. An app without auto-save never reports it.
 *
 * Only Safari is recorded, so only the library in Safari asks.
 */
import { mapState } from 'vuex'
import { ToggleButton } from 'vue-js-toggle-button'

export default {
  name: 'WhatsNewModal',
  components: { ToggleButton },
  data() {
    return {
      enabled: true,
      // A list asked for before the answer reached the app still says
      // undecided; it must not bring the dialog back.
      answered: false
    }
  },
  computed: {
    ...mapState([
      'lang',
      'bridge',
      'archive',
      'nativeDetected',
      'initialRefresh',
      'showAIConsentModal',
      'showSubscriptionModal',
      'showSuggestionReport',
      'splitPreview'
    ]),
    // Whatever the user opened themselves comes first; this dialog waits its
    // turn rather than stacking on top of a consent or purchase prompt.
    otherModalOpen() {
      return this.showAIConsentModal
        || this.showSubscriptionModal
        || this.showSuggestionReport
        || Boolean(this.splitPreview)
    },
    visible() {
      return this.nativeDetected
        && this.initialRefresh
        && Boolean(this.bridge) && this.bridge.mode === 'direct'
        && this.archive.undecided
        && !this.answered
        && !this.otherModalOpen
    },
    // Free and Plus see fewer days than the Mac keeps.
    planNote() {
      const { retentionDays, storageDays } = this.archive
      return retentionDays && storageDays && retentionDays < storageDays
        ? this.lang.archiveRetention.replace('{days}', retentionDays)
        : ''
    },
    note() {
      if (!this.enabled) return this.lang.whatsNewArchiveOff
      return this.archive.needsSiteAccess ? this.lang.archiveNeedsSiteAccess : this.lang.whatsNewArchiveOn
    }
  },
  watch: {
    visible: {
      immediate: true,
      handler(shown) {
        if (shown) this.focusDismiss()
      }
    }
  },
  mounted() {
    document.addEventListener('keydown', this.onKeydown)
  },
  beforeDestroy() {
    document.removeEventListener('keydown', this.onKeydown)
  },
  methods: {
    // The same setting as the switches in Auto-saved and General Preferences.
    dismiss() {
      const value = this.enabled ? 'true' : 'false'
      this.answered = true
      this.bridge.send({ cmd: 'SetDefault', name: 'auto-archive-enabled', value })
      this.$store.commit('setTabSpaceSetting', { key: 'auto-archive-enabled', value })
      this.$store.commit('setArchiveEnabled', this.enabled)
    },
    focusDismiss() {
      this.$nextTick(() => {
        if (this.$refs.dismissButton) this.$refs.dismissButton.focus()
      })
    },
    onKeydown(event) {
      if (event.key === 'Escape' && this.visible) this.dismiss()
    }
  }
}
</script>

<style scoped>
.whats-new-overlay {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1140;
  backdrop-filter: blur(4px);
}

.whats-new-modal {
  position: relative;
  background: var(--card-bg, #ffffff);
  color: var(--text-primary, #2d3748);
  border-radius: 16px;
  max-width: 520px;
  width: 90%;
  max-height: 90vh;
  overflow-y: auto;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
}

.whats-new-close {
  position: absolute;
  top: 14px;
  right: 14px;
  border: none;
  background: none;
  padding: 4px;
  cursor: pointer;
  color: var(--text-secondary, #718096);
  display: flex;
  align-items: center;
}

.whats-new-close .icon {
  width: 18px;
}

.modal-header {
  padding: 22px 24px 16px;
  border-bottom: 1px solid var(--border-color, #e2e8f0);
  background-image: linear-gradient(135deg, rgba(250, 128, 114, 0.16), rgba(250, 128, 114, 0.02));
  border-radius: 16px 16px 0 0;
}

.version-pill {
  display: inline-block;
  margin-bottom: 8px;
  padding: 2px 9px;
  border-radius: 999px;
  background: linear-gradient(135deg, #fa8072, #eb5205);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: 1.4;
}

.modal-header h2 {
  margin: 0;
  padding-right: 28px;
  font-size: 20px;
  font-weight: 700;
}

.modal-content {
  padding: 18px 24px 22px;
}

.lede {
  margin: 0 0 16px;
  font-size: 14px;
  line-height: 1.55;
}

.highlights {
  list-style: none;
  margin: 0 0 16px;
  padding: 0;
}

.highlights li {
  display: flex;
  gap: 12px;
  padding: 10px 0;
  border-top: 1px solid var(--border-color, #e2e8f0);
}

.highlights li:first-child {
  border-top: none;
}

.highlight-icon {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 2px;
  color: #fa8072;
}

.highlight-title {
  margin: 0 0 3px;
  font-size: 14px;
  font-weight: 600;
}

.highlight-detail {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary, #718096);
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(250, 128, 114, 0.12);
}

.switch-title {
  font-size: 14px;
  font-weight: 600;
}

.switch-note {
  margin: 8px 2px 16px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary, #718096);
}

.actions {
  display: flex;
  justify-content: flex-end;
}

.primary-action {
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 10px 18px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  background: #fa8072;
  color: #ffffff;
}

.primary-action:hover {
  background: #f4685a;
}

@media (max-width: 480px) {
  .primary-action {
    width: 100%;
  }
}
</style>
